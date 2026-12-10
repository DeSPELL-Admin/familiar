/**
 * What the owner put into a vault, for the vault page's "since deposit" (`VaultView.depositUsd`).
 *
 * The program keeps no deposit total in the vault account, but every deposit and withdrawal emits an event
 * (`Deposited`, `Withdrawn`) in its transaction's logs. `ChainDeposits` lists the vault's transactions back to the last
 * one it read (all pages), reads them oldest first a few dozen per pass, and moves its cursor only once the whole list
 * is read, so no stretch of history is skipped. An event counts only while the vault program itself is running: anyone
 * can name the vault in a transaction of their own program and log the same bytes. A listing with more than
 * MAX_SIGNATURES new transactions is not read (the page falls back) and is tried again an hour later, so spam that names
 * the vault cannot make the agent read without end; it can only hold the page on the first meeting's value. Each flow is valued at the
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
/** Past this many new transactions in one listing a vault's record is not read; its page falls back to the first
 * meeting, and the listing is tried again after TOO_MANY_RETRY_MS. */
export const MAX_SIGNATURES = 5000;
export const TOO_MANY_RETRY_MS = 3_600_000;
/** A hard cap on one listing, failed transactions included (they cost nothing to read, but listing them does). */
export const MAX_LISTED = 20_000;
/** After a pass that left transactions unread, the next one waits this long (not a minute, not at once). */
export const DEPOSITS_NEXT_PASS_MS = 5_000;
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
  /**
   * When the listing the flows are complete up to was taken (ISO); null while `flows` is null. A read of the vault
   * after it may already hold a flow the reader has not seen.
   */
  through(vault: string): string | null;
  /** Reads the vault's new transactions when a pass is due (a minute after the last, sooner mid-listing). Never throws. */
  refresh(vault: string): Promise<void>;
  /** Decimals of a mint (SOL: 9; others cached after the first read); null when not read yet. */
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
    config: { encoding: "jsonParsed"; commitment: "confirmed" },
  ): { send(): Promise<{ value: { data: unknown } | null }> };
}

interface VaultLog {
  flows: Flow[];
  /** The newest transaction whose list was read through; the next listing stops there. */
  cursor: string | null;
  /** Listed but not yet read, oldest first, and the newest of that listing (the cursor once they are read). */
  pending: { signature: string; at: string }[];
  head: string | null;
  /** When the pending listing was taken, ms. */
  listedAtMs: number;
  /** When the listing the flows are complete up to was taken, ms; null before the first is read through. */
  throughMs: number | null;
  done: boolean;
  /** Too many transactions to read: not counted, the listing is tried again after TOO_MANY_RETRY_MS. */
  tooMany: boolean;
  /** When the next pass may run. */
  dueAtMs: number;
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

  through(vault: string): string | null {
    const log = this.#logs.get(vault);
    return log?.done && !log.tooMany && log.throughMs !== null ? new Date(log.throughMs).toISOString() : null;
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
    if (log && now < log.dueAtMs) return Promise.resolve();
    const fresh: VaultLog = {
      flows: [],
      cursor: null,
      pending: [],
      head: null,
      listedAtMs: 0,
      throughMs: null,
      done: false,
      tooMany: false,
      dueAtMs: 0,
    };
    const pass = this.#pass(vault, log ?? fresh, now).finally(() => this.#running.delete(vault));
    this.#running.set(vault, pass);
    return pass;
  }

  /**
   * One pass: list what is new (when nothing is pending), read up to DEPOSITS_PER_PASS of it oldest first, and keep
   * what was read even when a call fails partway; a failed pass waits the usual minute, not the next page load.
   */
  async #pass(vault: string, log: VaultLog, now: number): Promise<void> {
    let { pending, head, listedAtMs } = log;
    try {
      if (pending.length === 0) {
        const listed = await this.#list(vault, log.cursor);
        if (listed === null) {
          this.#logs.set(vault, { ...log, tooMany: true, dueAtMs: now + TOO_MANY_RETRY_MS });
          this.#warn(
            `[deposits] ${vault}: more than ${MAX_SIGNATURES} new transactions (or ${MAX_LISTED} with failed ones), not read; again in an hour`,
          );
          return;
        }
        pending = listed.toRead;
        head = listed.newest ?? log.cursor;
        listedAtMs = now;
      }
    } catch (error) {
      this.#logs.set(vault, { ...log, dueAtMs: now + DEPOSITS_MIN_GAP_MS });
      this.#warn(`[deposits] ${vault}: could not list (${messageOf(error)})`);
      return;
    }
    const flows: Flow[] = [];
    let read = 0;
    let failure: unknown = null;
    try {
      for (const entry of pending.slice(0, DEPOSITS_PER_PASS)) {
        const tx = await this.#rpc
          .getTransaction(entry.signature as never, {
            encoding: "json",
            maxSupportedTransactionVersion: 0,
            commitment: "confirmed",
          })
          .send();
        // A node that has not caught up answers null: read it again later, never skip a listed transaction.
        if (!tx?.meta) throw new Error(`${entry.signature}: no transaction yet`);
        if (tx.meta.err === null) flows.push(...flowsOf(tx.meta.logMessages ?? [], vault, this.#program, entry.at));
        read += 1;
      }
    } catch (error) {
      failure = error;
    }
    const all = [...log.flows, ...flows];
    try {
      // Every mint the record needs: one that could not be read before is tried again.
      for (const mint of new Set(all.map((f) => f.mint))) await this.#readDecimals(mint);
    } catch (error) {
      failure ??= error;
    }
    const rest = pending.slice(read);
    this.#logs.set(vault, {
      flows: all,
      pending: rest,
      head,
      // The cursor moves only once the whole listing is read.
      cursor: rest.length === 0 ? head : log.cursor,
      listedAtMs,
      throughMs: rest.length === 0 ? listedAtMs : log.throughMs,
      done: log.done || rest.length === 0,
      tooMany: false,
      dueAtMs: failure
        ? now + DEPOSITS_MIN_GAP_MS
        : rest.length > 0
          ? now + DEPOSITS_NEXT_PASS_MS
          : now + DEPOSITS_MIN_GAP_MS,
    });
    if (failure) this.#warn(`[deposits] ${vault}: could not read (${messageOf(failure)})`);
  }

  /** Every transaction after `cursor`, oldest first, paging back through the RPC's newest-first lists; null past the cap. */
  async #list(
    vault: string,
    cursor: string | null,
  ): Promise<{ toRead: VaultLog["pending"]; newest: string | null } | null> {
    // Only transactions that succeeded are kept to read; failed ones move the cursor and count toward MAX_LISTED.
    const newestFirst: VaultLog["pending"] = [];
    let newest: string | null = null;
    let listed = 0;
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
      newest ??= page[0]?.signature ?? null;
      listed += page.length;
      for (const entry of page) {
        if (entry.err !== null) continue;
        newestFirst.push({
          signature: entry.signature,
          at: entry.blockTime === null ? this.#clock.now() : new Date(Number(entry.blockTime) * 1000).toISOString(),
        });
      }
      // Failed transactions are not read, so they count only toward the listing's own, higher cap.
      if (newestFirst.length > MAX_SIGNATURES || listed > MAX_LISTED) return null;
      if (page.length < PAGE) break;
      before = page.at(-1)?.signature;
    }
    return { toRead: newestFirst.reverse(), newest };
  }

  async #readDecimals(mint: string): Promise<void> {
    if (mint === NATIVE_MINT || this.#decimals.has(mint)) return;
    const info = await this.#rpc
      .getAccountInfo(mint as never, { encoding: "jsonParsed", commitment: "confirmed" })
      .send();
    const decimals = field(field(field(info.value?.data, "parsed"), "info"), "decimals");
    if (typeof decimals !== "number") throw new Error(`${mint}: no decimals`);
    this.#decimals.set(mint, decimals);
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
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[\d+\]$/.exec(line);
    if (invoke?.[1]) {
      running.push(invoke[1]);
      continue;
    }
    if (/^Program [1-9A-HJ-NP-Za-km-z]{32,44} (success$|failed)/.test(line)) {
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
      const amount = u64(72);
      if (key(8) !== vault || amount === 0n) continue;
      out.push({ at, mint: key(40), amount });
    }
    if (kind === "withdraw" && bytes.length >= 8 + 112) {
      if (key(8) !== vault) continue;
      const amount = u64(104);
      // A sweep-only withdrawal moves no tokens.
      if (amount > 0n) out.push({ at, mint: key(72), amount: -amount });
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

/** What a meeting snapshot gives the valuation: the pool price and the JitoSOL it held (for its SOL rate). */
export interface PriceSnapshot {
  readAt: string;
  price: number;
  holdings?: { jitoSol: number; jitoSolInSol: number };
}

/**
 * The vault's deposit value: the chain's flows (net of withdrawals) when they are known, every one can be valued and
 * the net is above zero; else the first meeting's value; else the value now. A demo vault keeps its own figure.
 * A net at or below zero (more taken out than put in) is no base for "since deposit" and falls back too. A token the
 * agent cannot value (the position NFT taken out by hand) also falls back.
 */
export function depositValueOf(
  vault: VaultState,
  flows: readonly Flow[] | null,
  decimals: (mint: string) => number | null,
  snapshots: readonly PriceSnapshot[],
  firstMeetingUsd: number | null,
): DepositValue {
  if (vault.provider === "demo") return { usd: vault.depositUsd, source: "demo" };
  if (flows && flows.length > 0) {
    let usd = 0;
    let known = true;
    for (const flow of flows) {
      const value = flowUsd(flow, vault, decimals, snapshotNear(flow.at, snapshots));
      if (value === null) known = false;
      else usd += value;
    }
    if (known && usd > 0) return { usd, source: "chain" };
  }
  if (firstMeetingUsd !== null && firstMeetingUsd > 0) return { usd: firstMeetingUsd, source: "first-meeting" };
  return { usd: vault.valueUsd, source: "current-value" };
}

/**
 * The flows up to `at` (DES-1031): what a read taken then already held. A flow's time is its block's second, so one in
 * the same second as the read counts as held.
 */
export function flowsUpTo(flows: readonly Flow[], at: string): Flow[] {
  const t = Date.parse(at);
  return flows.filter((f) => Date.parse(f.at) <= t);
}

/** Each flow in USD at its time (+ in, − out), valued at the snapshot nearest to it; null for one it cannot value. */
export function flowValuesOf(
  vault: VaultState,
  flows: readonly Flow[],
  decimals: (mint: string) => number | null,
  snapshots: readonly PriceSnapshot[],
): { at: string; usd: number | null }[] {
  return flows.map((flow) => ({ at: flow.at, usd: flowUsd(flow, vault, decimals, snapshotNear(flow.at, snapshots)) }));
}

function flowUsd(
  flow: Flow,
  vault: VaultState,
  decimals: (mint: string) => number | null,
  near: PriceSnapshot | null,
): number | null {
  const places = decimals(flow.mint);
  if (places === null) return null;
  const units = Number(flow.amount) / 10 ** places;
  const price = near?.price ?? vault.price;
  // `mints.sol` is the vault's base token (JUP in a JUP/USDC vault, DES-991), priced by the pool.
  if (flow.mint === vault.mints.sol) return units * price;
  // Native SOL in a vault whose base is another token: only stray lamports swept out with a withdrawal. The vault's
  // value never counted them, so they take nothing off what the owner put in.
  if (flow.mint === NATIVE_MINT) return 0;
  if (flow.mint === vault.mints.usdc) return units;
  if (flow.mint === vault.mints.jitoSol) {
    // The stake pool's rate when the agent last saw JitoSOL near then, else now.
    const rate = [near?.holdings, vault.holdings].find((h) => h && h.jitoSol > 0);
    return rate ? units * (rate.jitoSolInSol / rate.jitoSol) * price : null;
  }
  return null;
}

/** The snapshot nearest in time to `at` with a price; null when there is none. */
export function snapshotNear(at: string, snapshots: readonly PriceSnapshot[]): PriceSnapshot | null {
  const t = Date.parse(at);
  let best: { gap: number; snap: PriceSnapshot } | null = null;
  for (const snap of snapshots) {
    const gap = Math.abs(Date.parse(snap.readAt) - t);
    if (snap.price > 0 && (!best || gap < best.gap)) best = { gap, snap };
  }
  return best?.snap ?? null;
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
