/**
 * What the owner put into a vault, for the vault page's "since deposit" (`VaultView.depositUsd`).
 *
 * The program keeps no deposit total in the vault account, but every deposit and withdrawal emits an event
 * (`Deposited`, `Withdrawn`) in its transaction's logs. `ChainDeposits` lists the vault's transactions back to the last
 * one it read (all pages), reads them oldest first a few dozen per pass, and moves its cursor only once the whole list
 * is read, so no stretch of history is skipped. An event counts only while the vault program itself is running: anyone
 * can name the vault in a transaction of their own program and log the same bytes. A vault with more than
 * MAX_SIGNATURES transactions is not read (the page falls back), so spam cannot make the agent read without end. Each flow is valued at the
 * pool price the agent saw nearest to it (a meeting's snapshot, else the price now): USDC is exact, SOL is as close as
 * the snapshots go.
 *
 * Without a chain record (demo, or before the first read) the vault page falls back to the first meeting's value
 * (the Track record's `startUsd`), and without that to the value now; `depositSource` says which.
 */
import { getBase58Decoder, getBase64Encoder } from "@solana/kit";
import type { Clock, VaultState } from "./ports.ts";
import type { DepositBasis } from "./types.ts";

const NATIVE_MINT = "So11111111111111111111111111111111111111112";
/** Anchor event discriminators from the program's IDL (sol/program/client/idl/familiar_vault.json). */
const DEPOSITED = [111, 141, 26, 45, 161, 35, 100, 57];
const WITHDRAWN = [20, 89, 223, 198, 194, 124, 219, 13];
/** The shortest gap between two reads of one vault's new transactions. */
export const DEPOSITS_MIN_GAP_MS = 60_000;
/** Transactions read per pass, oldest first: a long history is read over several passes, not in one burst. */
export const DEPOSITS_PER_PASS = 40;
/** Past this many transactions a vault's record is not read at all; its page falls back to the first meeting. */
export const MAX_SIGNATURES = 2000;
const PAGE = 1000;

/** One token movement into (+) or out of (−) the vault, raw units of `mint`. */
export interface Flow {
  at: string;
  mint: string;
  amount: bigint;
}

export interface DepositReader {
  /** The vault's flows so far; null before the first read finished. Never throws. */
  flows(vault: string): Flow[] | null;
  /** Reads the vault's new transactions unless it read them less than DEPOSITS_MIN_GAP_MS ago. Never throws. */
  refresh(vault: string): Promise<void>;
  /** Decimals of a mint other than SOL (cached after the first read); null when it could not be read. */
  decimals(mint: string): number | null;
}

/** The RPC calls the reader needs, so a test can stand in for them. */
export interface DepositRpc {
  getSignaturesForAddress(
    address: never,
    config: { until?: never; before?: never; limit: number; commitment: "confirmed" },
  ): { send(): Promise<readonly { signature: string; err: unknown; blockTime: bigint | number | null }[]> };
  getTransaction(
    signature: never,
    config: { encoding: "json"; maxSupportedTransactionVersion: 0; commitment: "confirmed" },
  ): { send(): Promise<{ meta: { err: unknown; logMessages: readonly string[] | null } | null } | null> };
  getAccountInfo(
    address: never,
    config: { encoding: "jsonParsed" },
  ): { send(): Promise<{ value: { data: unknown } | null }> };
}

interface VaultLog {
  flows: Flow[];
  /** The newest transaction whose list was read through; the next listing stops there. */
  cursor: string | null;
  /** Listed but not yet read, oldest first, and the newest of that listing (the cursor once they are read). */
  pending: { signature: string; at: string; failed: boolean }[];
  head: string | null;
  readAtMs: number;
  done: boolean;
  /** Too many transactions to read: never counted. */
  tooMany: boolean;
}

export class ChainDeposits implements DepositReader {
  readonly #rpc: DepositRpc;
  readonly #program: string;
  readonly #clock: Clock;
  readonly #warn: (line: string) => void;
  readonly #logs = new Map<string, VaultLog>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #decimals = new Map<string, number>();

  /** `program`: the vault program's id; only its events count. */
  constructor(
    rpc: DepositRpc,
    program: string,
    clock: Clock,
    warn: (line: string) => void = (line) => console.warn(line),
  ) {
    this.#rpc = rpc;
    this.#program = program;
    this.#clock = clock;
    this.#warn = warn;
  }

  flows(vault: string): Flow[] | null {
    const log = this.#logs.get(vault);
    return log?.done && !log.tooMany ? log.flows : null;
  }

  decimals(mint: string): number | null {
    if (mint === NATIVE_MINT) return 9;
    return this.#decimals.get(mint) ?? null;
  }

  refresh(vault: string): Promise<void> {
    const running = this.#running.get(vault);
    if (running) return running;
    const now = Date.parse(this.#clock.now());
    const log = this.#logs.get(vault);
    if (log?.tooMany || (log && now - log.readAtMs < DEPOSITS_MIN_GAP_MS)) return Promise.resolve();
    const fresh: VaultLog = {
      flows: [],
      cursor: null,
      pending: [],
      head: null,
      readAtMs: now,
      done: false,
      tooMany: false,
    };
    const pass = this.#pass(vault, log ?? fresh, now)
      .catch((error) => this.#warn(`[deposits] ${vault}: could not read (${messageOf(error)})`))
      .finally(() => this.#running.delete(vault));
    this.#running.set(vault, pass);
    return pass;
  }

  async #pass(vault: string, log: VaultLog, now: number): Promise<void> {
    let { pending, head } = log;
    if (pending.length === 0) {
      const listed = await this.#list(vault, log.cursor);
      if (listed === null) {
        this.#logs.set(vault, { ...log, tooMany: true, readAtMs: now });
        this.#warn(`[deposits] ${vault}: more than ${MAX_SIGNATURES} transactions, the deposit record is not read`);
        return;
      }
      pending = listed;
      head = listed.at(-1)?.signature ?? log.cursor;
    }
    const batch = pending.slice(0, DEPOSITS_PER_PASS);
    const flows: Flow[] = [];
    for (const entry of batch) {
      if (entry.failed) continue;
      const tx = await this.#rpc
        .getTransaction(entry.signature as never, {
          encoding: "json",
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        })
        .send();
      if (!tx?.meta || tx.meta.err !== null) continue;
      flows.push(...flowsOf(tx.meta.logMessages ?? [], vault, this.#program, entry.at));
    }
    for (const flow of flows) await this.#readDecimals(flow.mint);
    const rest = pending.slice(batch.length);
    this.#logs.set(vault, {
      ...log,
      flows: [...log.flows, ...flows],
      pending: rest,
      head,
      // The cursor moves only once the whole listing is read: a failed pass re-reads the same rest.
      cursor: rest.length === 0 ? head : log.cursor,
      // A pass that left transactions unread is due again at once.
      readAtMs: rest.length > 0 ? Number.NEGATIVE_INFINITY : now,
      done: log.done || rest.length === 0,
    });
  }

  /** Every transaction after `cursor`, oldest first, paging back through the RPC's newest-first lists; null past the cap. */
  async #list(vault: string, cursor: string | null): Promise<VaultLog["pending"] | null> {
    const newestFirst: VaultLog["pending"] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.#rpc
        .getSignaturesForAddress(vault as never, {
          ...(cursor ? { until: cursor as never } : {}),
          ...(before ? { before: before as never } : {}),
          limit: PAGE,
          commitment: "confirmed",
        })
        .send();
      for (const entry of page) {
        newestFirst.push({
          signature: entry.signature,
          at: entry.blockTime === null ? this.#clock.now() : new Date(Number(entry.blockTime) * 1000).toISOString(),
          failed: entry.err !== null,
        });
      }
      if (newestFirst.length > MAX_SIGNATURES) return null;
      if (page.length < PAGE) break;
      before = page.at(-1)?.signature;
    }
    return newestFirst.reverse();
  }

  async #readDecimals(mint: string): Promise<void> {
    if (mint === NATIVE_MINT || this.#decimals.has(mint)) return;
    const info = await this.#rpc.getAccountInfo(mint as never, { encoding: "jsonParsed" }).send();
    const decimals = field(field(field(info.value?.data, "parsed"), "info"), "decimals");
    if (typeof decimals === "number") this.#decimals.set(mint, decimals);
  }
}

/**
 * The vault's deposits and withdrawals in one transaction's logs ("Program data: <base64 event>"), counted only while
 * `program` is the one running (followed through the "Program <id> invoke [n]" / "success" / "failed" lines).
 */
export function flowsOf(logs: readonly string[], vault: string, program: string, at: string): Flow[] {
  const out: Flow[] = [];
  const base58 = getBase58Decoder();
  const running: string[] = [];
  for (const line of logs) {
    const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
    if (invoke?.[1]) {
      running.push(invoke[1]);
      continue;
    }
    if (/^Program \S+ (success|failed)/.test(line)) {
      running.pop();
      continue;
    }
    if (!line.startsWith("Program data: ") || running.at(-1) !== program) continue;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(getBase64Encoder().encode(line.slice("Program data: ".length)));
    } catch {
      continue;
    }
    const kind = startsWith(bytes, DEPOSITED) ? "deposit" : startsWith(bytes, WITHDRAWN) ? "withdraw" : null;
    if (!kind) continue;
    const key = (offset: number) => base58.decode(bytes.subarray(offset, offset + 32));
    const u64 = (offset: number) => new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
    // Deposited { vault, mint, amount } · Withdrawn { vault, to, mint, amount, lamports }
    if (kind === "deposit" && bytes.length >= 8 + 72) {
      if (key(8) !== vault) continue;
      out.push({ at, mint: key(40), amount: u64(72) });
    }
    if (kind === "withdraw" && bytes.length >= 8 + 112) {
      if (key(8) !== vault) continue;
      out.push({ at, mint: key(72), amount: -u64(104) });
      // Stray lamports swept to the owner leave with the withdrawal.
      const lamports = u64(112);
      if (lamports > 0n) out.push({ at, mint: NATIVE_MINT, amount: -lamports });
    }
  }
  return out;
}

export interface DepositValue {
  usd: number;
  source: DepositBasis;
}

/**
 * The vault's deposit value: the chain's flows (net of withdrawals) when they are known and every one can be valued,
 * else the first meeting's value, else the value now. A demo vault keeps its own figure.
 */
export function depositValueOf(
  vault: VaultState,
  flows: readonly Flow[] | null,
  decimals: (mint: string) => number | null,
  snapshots: readonly { readAt: string; price: number }[],
  firstMeetingUsd: number | null,
): DepositValue {
  if (vault.provider === "demo") return { usd: vault.depositUsd, source: "demo" };
  if (flows && flows.length > 0) {
    let usd = 0;
    let known = true;
    for (const flow of flows) {
      const value = flowUsd(flow, vault, decimals, priceNear(flow.at, snapshots, vault.price));
      if (value === null) known = false;
      else usd += value;
    }
    if (known) return { usd, source: "chain" };
  }
  if (firstMeetingUsd !== null) return { usd: firstMeetingUsd, source: "first-meeting" };
  return { usd: vault.valueUsd, source: "current-value" };
}

function flowUsd(
  flow: Flow,
  vault: VaultState,
  decimals: (mint: string) => number | null,
  price: number,
): number | null {
  const places = decimals(flow.mint);
  if (places === null) return null;
  const units = Number(flow.amount) / 10 ** places;
  if (flow.mint === vault.mints.sol || flow.mint === NATIVE_MINT) return units * price;
  if (flow.mint === vault.mints.usdc) return units;
  if (flow.mint === vault.mints.jitoSol && vault.holdings.jitoSol > 0) {
    return units * (vault.holdings.jitoSolInSol / vault.holdings.jitoSol) * price;
  }
  return null;
}

/** The snapshot price nearest in time to `at`; `now` when there is none. */
export function priceNear(at: string, snapshots: readonly { readAt: string; price: number }[], now: number): number {
  const t = Date.parse(at);
  let best: { gap: number; price: number } | null = null;
  for (const s of snapshots) {
    const gap = Math.abs(Date.parse(s.readAt) - t);
    if (s.price > 0 && (!best || gap < best.gap)) best = { gap, price: s.price };
  }
  return best?.price ?? now;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
