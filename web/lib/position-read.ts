import type { ChainKey, Hex } from "@familiar/shared";
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, toEventSelector } from "viem";
import type { Amounts } from "./deposit.ts";
import type { PoolDeployment } from "./onchain.ts";
import {
  BPS,
  isClosed,
  type PoolRange,
  previewWithdraw,
  type ReadCall,
  readHoldings,
  readPoolRange,
  toScreen,
  VAULT_OWNER_ABI,
  type VaultHoldings,
} from "./owner-liquidity.ts";

/**
 * The position card read from the chain (DES-900), for the owner and for anyone watching the vault: what it holds and
 * its fees now, its range around the pool price, and its deposits and withdrawals for "since deposit", "vs. just
 * holding" and APR. Amounts are [base, quote] and values are in the quote token (a USD stablecoin on both pools).
 */
export const DEPOSITED_TOPIC = toEventSelector("event Deposited(uint256 amount0, uint256 amount1)");
export const WITHDRAWN_TOPIC = toEventSelector("event Withdrawn(uint256 shareBps, uint256 amount0, uint256 amount1)");

/** One vault event: its first topic, data, block and time (ms). */
export interface RawLog {
  topic0: Hex;
  data: Hex;
  block: bigint;
  at: number;
}

/** A deposit or withdrawal, with the pool price (quote per base) at its block when it could be read. */
export interface Flow {
  kind: "deposit" | "withdraw";
  block: bigint;
  at: number;
  amounts: Amounts;
  price: number | null;
}

export interface PositionRead {
  holdings: VaultHoldings;
  pool: PoolRange;
  /** Uncollected fees, [base, quote]; null when the RPC could not simulate the withdrawal. */
  fees: Amounts | null;
  /** Oldest first; null when the explorer could not be read or has not caught up with the owner's last move. */
  flows: Flow[] | null;
  /** The explorer did not show the owner's last deposit or withdrawal yet. */
  catchingUp?: boolean;
}

/**
 * The public RPCs cap `eth_getLogs` (Unichain 1,000 blocks, Hedera 7 days), so the vault's events come from the
 * chain's explorer API: Blockscout on Unichain Sepolia, the mirror node on Hedera testnet.
 */
const MAX_PAGES = 20;

type Fetcher = typeof fetch;

async function getJson(fetcher: Fetcher, url: string): Promise<unknown> {
  const res = await fetcher(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`the explorer answered ${res.status}`);
  return res.json();
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null;
}

function rawLog(topic0: unknown, data: unknown, block: unknown, at: number): RawLog | null {
  if (typeof topic0 !== "string" || typeof data !== "string" || !Number.isFinite(at)) return null;
  if (typeof block !== "number" && typeof block !== "string") return null;
  return { topic0: topic0.toLowerCase() as Hex, data: data as Hex, block: BigInt(block), at };
}

async function blockscoutLogs(vault: Hex, fetcher: Fetcher): Promise<RawLog[]> {
  const base = `https://unichain-sepolia.blockscout.com/api/v2/addresses/${vault}/logs`;
  const out: RawLog[] = [];
  let next: Record<string, unknown> | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = next ? `?${new URLSearchParams(Object.entries(next).map(([k, v]) => [k, String(v)]))}` : "";
    const body = await getJson(fetcher, base + query);
    if (!isRecord(body) || !Array.isArray(body.items)) throw new Error("the explorer answered in another shape");
    for (const it of body.items) {
      if (!isRecord(it) || !Array.isArray(it.topics)) continue;
      const log = rawLog(it.topics[0], it.data, it.block_number, Date.parse(String(it.block_timestamp)));
      if (log) out.push(log);
    }
    next = isRecord(body.next_page_params) ? body.next_page_params : null;
    if (!next) return out;
  }
  // Blockscout pages newest first: a cut-off history would miss the first deposit.
  throw new Error(`the vault has more than ${MAX_PAGES} pages of events`);
}

async function mirrorLogs(vault: Hex, fetcher: Fetcher): Promise<RawLog[]> {
  const host = "https://testnet.mirrornode.hedera.com";
  const out: RawLog[] = [];
  let path: string | null = `/api/v1/contracts/${vault}/results/logs?order=asc&limit=100`;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (!path) return out;
    const body = await getJson(fetcher, host + path);
    if (!isRecord(body) || !Array.isArray(body.logs)) throw new Error("the explorer answered in another shape");
    for (const it of body.logs) {
      if (!isRecord(it) || !Array.isArray(it.topics)) continue;
      const log = rawLog(it.topics[0], it.data, it.block_number, Number(it.timestamp) * 1000);
      if (log) out.push(log);
    }
    const links: unknown = body.links;
    path = isRecord(links) && typeof links.next === "string" && links.next.startsWith("/") ? links.next : null;
  }
  if (!path) return out;
  throw new Error(`the vault has more than ${MAX_PAGES} pages of events`);
}

/** The vault's Deposited and Withdrawn events, oldest first. */
export async function readVaultLogs(chain: ChainKey, vault: Hex, fetcher: Fetcher): Promise<RawLog[]> {
  const all = chain === "hedera-testnet" ? await mirrorLogs(vault, fetcher) : await blockscoutLogs(vault, fetcher);
  return all
    .filter((l) => l.topic0 === DEPOSITED_TOPIC || l.topic0 === WITHDRAWN_TOPIC)
    .sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));
}

/** The events as deposits and withdrawals on screen, prices not read yet. */
export function flowsFrom(d: PoolDeployment, logs: RawLog[]): Flow[] {
  return logs.map((l) => {
    if (l.topic0 === DEPOSITED_TOPIC) {
      const [a0, a1] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], l.data);
      return { kind: "deposit", block: l.block, at: l.at, amounts: toScreen(d, [a0, a1]), price: null };
    }
    const [, a0, a1] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], l.data);
    return { kind: "withdraw", block: l.block, at: l.at, amounts: toScreen(d, [a0, a1]), price: null };
  });
}

export interface ReadOptions {
  /** The block every chain read is pinned to, so holdings and the withdraw simulation see the same state. */
  block?: bigint;
  /**
   * Right after the owner added or removed, the explorer must show at least this many deposits and withdrawals (one
   * more than before); until it does the history stays out (`flows: null`, `catchingUp`), not counted without it.
   */
  minFlows?: number;
  /** Tries and the wait between them while the explorer catches up. */
  tries?: number;
  waitMs?: number;
}

/** Everything the card shows, read through the public RPC and the explorer. */
export async function readPosition(
  d: PoolDeployment,
  vault: Hex,
  read: ReadCall,
  fetcher: Fetcher = (input, init) => fetch(input, init),
  o: ReadOptions = {},
): Promise<PositionRead> {
  const block = o.block;
  const at: ReadCall = block === undefined ? read : (call) => read({ ...call, block });
  const [holdings, pool, owner] = await Promise.all([
    readHoldings(d, vault, at),
    readPoolRange(d, vault, at),
    at({ to: vault, data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "owner" }) }).then((r) =>
      decodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "owner", data: r }),
    ),
  ]);
  const [preview, history] = await Promise.all([
    previewWithdraw(d, vault, owner, BPS, holdings.amounts, at),
    readHistory(d, vault, read, fetcher, o),
  ]);
  return { holdings, pool, fees: preview.fees, flows: history.flows, catchingUp: history.catchingUp };
}

/** The deposits and withdrawals with their prices, waiting for the explorer when `minFlows` asks for it. */
export async function readHistory(
  d: PoolDeployment,
  vault: Hex,
  read: ReadCall,
  fetcher: Fetcher,
  o: ReadOptions,
): Promise<{ flows: Flow[] | null; catchingUp: boolean }> {
  const tries = o.tries ?? 10;
  let logs: RawLog[] | null = null;
  for (let i = 0; i < tries; i++) {
    try {
      logs = await readVaultLogs(d.chain, vault, fetcher);
    } catch {
      return { flows: null, catchingUp: false };
    }
    if (logs.length >= (o.minFlows ?? 0)) break;
    logs = null;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, o.waitMs ?? 3000));
  }
  if (!logs) return { flows: null, catchingUp: true };
  const flows = await Promise.all(
    flowsFrom(d, logs).map(async (f) => ({
      ...f,
      price: await readPoolRange(d, vault, (call) => read({ ...call, block: f.block })).then(
        (r) => r.price,
        () => null,
      ),
    })),
  );
  return { flows, catchingUp: false };
}

export type RangeStatus = "in" | "edge" | "out" | "closed";

export interface PositionSummary {
  /** Holdings and uncollected fees at the pool price. */
  value: number;
  /** [base, quote]: amount, value and share of the holdings' value (percent). */
  tokens: [TokenLine, TokenLine];
  fees: { amounts: Amounts; value: number } | null;
  status: RangeStatus;
  /** What the vault made since the first deposit: now plus what went out, minus what went in, at the prices then. */
  sinceDeposit: { value: number; percent: number } | null;
  /** Against keeping the deposited tokens (less the withdrawn ones) in the wallet, both at today's price. */
  vsHold: number | null;
  /** `sinceDeposit` as a yearly rate; null in the first hour, when it would mean little. */
  apr: number | null;
}

export interface TokenLine {
  amount: number;
  value: number;
  percent: number;
}

const HOUR = 3_600_000;
const YEAR = 365 * 24 * HOUR;
/** Within this share of the range's width from an edge, the range is "near edge". */
const EDGE_SHARE = 0.1;

export function rangeStatus(p: Pick<PositionRead, "holdings" | "pool">): RangeStatus {
  if (isClosed(p.holdings)) return "closed";
  const { price, range } = p.pool;
  if (price < range.lo || price > range.hi) return "out";
  const room = Math.min(price - range.lo, range.hi - price) / (range.hi - range.lo);
  return room < EDGE_SHARE ? "edge" : "in";
}

export function summarize(p: PositionRead, now: number): PositionSummary {
  const price = p.pool.price;
  const worth = (a: Amounts, at: number = price) => a[0] * at + a[1];
  const base = p.holdings.amounts[0] * price;
  const quote = p.holdings.amounts[1];
  const held = base + quote;
  const fees = p.fees ? { amounts: p.fees, value: worth(p.fees) } : null;
  const value = held + (fees?.value ?? 0);
  const share = (v: number) => (held > 0 ? (v / held) * 100 : 0);
  const tokens: [TokenLine, TokenLine] = [
    { amount: p.holdings.amounts[0], value: base, percent: share(base) },
    { amount: quote, value: quote, percent: share(quote) },
  ];
  const deposits = (p.flows ?? []).filter((f) => f.kind === "deposit");
  if (!p.flows || deposits.length === 0) {
    return { value, tokens, fees, status: rangeStatus(p), sinceDeposit: null, vsHold: null, apr: null };
  }
  let inThen = 0;
  let outThen = 0;
  let inNow = 0;
  let outNow = 0;
  for (const f of p.flows) {
    const then = f.price === null ? 0 : worth(f.amounts, f.price);
    const today = worth(f.amounts);
    if (f.kind === "deposit") {
      inThen += then;
      inNow += today;
    } else {
      outThen += then;
      outNow += today;
    }
  }
  // A flow whose price at its block could not be read would be valued at today's price without saying so: leave the
  // lines that need it out instead. vs. holding values everything at today's price, so it stays.
  const vsHold = value + outNow - inNow;
  if (p.flows.some((f) => f.price === null)) {
    return { value, tokens, fees, status: rangeStatus(p), sinceDeposit: null, vsHold, apr: null };
  }
  const made = value + outThen - inThen;
  const percent = inThen > 0 ? (made / inThen) * 100 : 0;
  const elapsed = now - (deposits[0]?.at ?? now);
  return {
    value,
    tokens,
    fees,
    status: rangeStatus(p),
    sinceDeposit: { value: made, percent },
    vsHold,
    apr: elapsed >= HOUR ? percent * (YEAR / elapsed) : null,
  };
}
