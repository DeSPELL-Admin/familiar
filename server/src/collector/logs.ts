/**
 * The collector's one log feed per chain: the PoolManager's `Swap` events for our pools (each carries the pool id, price,
 * tick and liquidity) and the factory's `VaultCreated` events (new vaults to watch). Both are filtered by topic at the
 * node, so a shared PoolManager's other pools cost nothing. Unichain reads them with `eth_getLogs`; Hedera from the
 * Mirror Node, which serves EVM logs with their consensus timestamps.
 */
import type { Address, Hex, Log as ViemLog } from "viem";
import { decodeEventLog, encodeEventTopics, parseAbiItem, toEventSelector } from "viem";
import { swapEvent } from "../replayer/v4.ts";

export const vaultCreatedEvent = parseAbiItem(
  "event VaultCreated(address indexed vault, address indexed owner, address indexed agent, bytes32 poolId, uint8 tierCeiling)",
);

export const SWAP_TOPIC: Hex = toEventSelector(swapEvent);
export const VAULT_CREATED_TOPIC: Hex = toEventSelector(vaultCreatedEvent);

/** A log from either source, with the time it was mined. */
export interface ChainLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: number;
  logIndex: number;
  txHash: Hex;
  /** Block (Unichain) or consensus (Hedera) time, Unix ms. */
  timestampMs: number;
}

export interface SwapLog {
  kind: "swap";
  poolId: Hex;
  amount0: bigint;
  amount1: bigint;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  tick: number;
  log: ChainLog;
}

export interface VaultCreatedLog {
  kind: "vault-created";
  vault: Address;
  owner: Address;
  agent: Address;
  poolId: Hex;
  tierCeiling: number;
  log: ChainLog;
}

export type CollectorEvent = SwapLog | VaultCreatedLog;

const ABI = [swapEvent, vaultCreatedEvent] as const;

/** Decodes a Swap or VaultCreated log; anything else is null. */
export function decodeCollectorLog(log: ChainLog): CollectorEvent | null {
  const topic0 = log.topics[0]?.toLowerCase();
  if (topic0 !== SWAP_TOPIC && topic0 !== VAULT_CREATED_TOPIC) return null;
  const decoded = decodeEventLog({ abi: ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
  if (decoded.eventName === "Swap") {
    const a = decoded.args;
    return {
      kind: "swap",
      poolId: a.id.toLowerCase() as Hex,
      amount0: a.amount0,
      amount1: a.amount1,
      sqrtPriceX96: a.sqrtPriceX96,
      liquidity: a.liquidity,
      tick: a.tick,
      log,
    };
  }
  const a = decoded.args;
  return {
    kind: "vault-created",
    vault: a.vault,
    owner: a.owner,
    agent: a.agent,
    poolId: a.poolId.toLowerCase() as Hex,
    tierCeiling: a.tierCeiling,
    log,
  };
}

/** Topics of a Swap event for one pool, for tests and fakes. */
export function swapTopics(poolId: Hex, sender: Address): Hex[] {
  return encodeEventTopics({ abi: [swapEvent], eventName: "Swap", args: { id: poolId, sender } }) as Hex[];
}

/** One `eth_getLogs` / Mirror Node filter: an emitter and its topics (an array at a position means any of them). */
export interface LogFilter {
  address: Address;
  topics: (Hex | Hex[] | null)[];
}

/** Swaps of the given pools only (topic1 is the pool id). */
export function poolSwapFilter(poolManager: Address, poolIds: Hex[]): LogFilter {
  return { address: poolManager, topics: [SWAP_TOPIC, poolIds.map((id) => id.toLowerCase() as Hex)] };
}

export function vaultCreatedFilter(factory: Address): LogFilter {
  return { address: factory, topics: [VAULT_CREATED_TOPIC] };
}

export interface LogSource {
  /** Where the feed reads from, for status and logs ("eth_getLogs host", "mirror host"). */
  readonly label: string;
  /** New logs since the last call, oldest first. The first call starts at the configured look-back. */
  next(): Promise<ChainLog[]>;
  /** The last call read up to the head; false while a backfill is still being read in parts. */
  readonly caughtUp: boolean;
}

/** The part of a viem public client the RPC source uses. */
export interface LogClient {
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getLogs(args: {
    address: Address;
    topics: (Hex | Hex[] | null)[];
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<ViemLog[]>;
}

export interface RpcLogSourceOptions {
  client: LogClient;
  filters: LogFilter[];
  /** Blocks to read back on the first call (Unichain: ~1 s blocks, so 3,600 is an hour of wall time). */
  lookbackBlocks: number;
  /** Largest block range per eth_getLogs call (the public Unichain RPC allows 1,000). */
  maxRange: number;
  /** Ranges read per call, so a long backfill is spread over several polls. Default 50. */
  maxRangesPerCall?: number;
  label: string;
}

/** Unichain: `eth_getLogs` per filter, in block ranges, following the chain head. */
export class RpcLogSource implements LogSource {
  readonly label: string;
  readonly #o: RpcLogSourceOptions;
  #cursor: bigint | null = null;
  #caughtUp = false;

  constructor(options: RpcLogSourceOptions) {
    this.#o = options;
    this.label = options.label;
  }

  get caughtUp(): boolean {
    return this.#caughtUp;
  }

  async next(): Promise<ChainLog[]> {
    const head = await this.#o.client.getBlockNumber();
    if (this.#cursor === null) {
      const back = BigInt(this.#o.lookbackBlocks);
      this.#cursor = head > back ? head - back : 0n;
    }
    const out: ChainLog[] = [];
    const range = BigInt(this.#o.maxRange);
    const maxRanges = this.#o.maxRangesPerCall ?? 50;
    for (let read = 0; this.#cursor < head && read < maxRanges; read++) {
      const from: bigint = this.#cursor + 1n;
      const to: bigint = head - from + 1n > range ? from + range - 1n : head;
      let logs: ChainLog[];
      try {
        const raw: ViemLog[] = [];
        for (const f of this.#o.filters) {
          raw.push(...(await this.#o.client.getLogs({ ...f, fromBlock: from, toBlock: to })));
        }
        logs = await this.#withTimes(raw);
      } catch (error) {
        // Keep the ranges already read (their logs go out now); this range is retried next call.
        if (read === 0) throw error;
        break;
      }
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      out.push(...logs);
      this.#cursor = to;
    }
    this.#caughtUp = this.#cursor >= head;
    return out;
  }

  /** Uses each log's `blockTimestamp` when the node sends it, else reads the block (once per block). */
  async #withTimes(logs: ViemLog[]): Promise<ChainLog[]> {
    const times = new Map<bigint, number>();
    const out: ChainLog[] = [];
    for (const l of logs) {
      if (l.blockNumber === null || l.logIndex === null || l.transactionHash === null) continue;
      const sent = (l as { blockTimestamp?: bigint | Hex | null }).blockTimestamp;
      let timestampMs = sent === undefined || sent === null ? times.get(l.blockNumber) : Number(BigInt(sent)) * 1000;
      if (timestampMs === undefined) {
        const block = await this.#o.client.getBlock({ blockNumber: l.blockNumber });
        timestampMs = Number(block.timestamp) * 1000;
        times.set(l.blockNumber, timestampMs);
      }
      out.push({
        address: l.address,
        topics: l.topics as Hex[],
        data: l.data,
        blockNumber: Number(l.blockNumber),
        logIndex: l.logIndex,
        txHash: l.transactionHash,
        timestampMs,
      });
    }
    return out;
  }
}

interface MirrorLog {
  address: string;
  data: string;
  index: number;
  topics: string[];
  block_number: number;
  transaction_hash: string;
  /** Consensus time, "seconds.nanoseconds". */
  timestamp: string;
}

export interface MirrorLogSourceOptions {
  /** e.g. https://testnet.mirrornode.hedera.com */
  baseUrl: string;
  filters: LogFilter[];
  /** How far back the first call reads, ms. The Mirror Node allows at most 7 days with topic filters. */
  lookbackMs: number;
  /** Pages (100 logs each) per filter per call, so a long backfill is spread over several polls. */
  maxPages?: number;
  fetch?: typeof fetch;
  now?: () => number;
  label: string;
}

/** "seconds.nanoseconds" -> nanoseconds, for ordering. */
function nanos(timestamp: string): bigint {
  const [s = "0", n = "0"] = timestamp.split(".");
  return BigInt(s) * 1_000_000_000n + BigInt(n.padEnd(9, "0").slice(0, 9));
}

function timestampOf(ns: bigint): string {
  return `${ns / 1_000_000_000n}.${(ns % 1_000_000_000n).toString().padStart(9, "0")}`;
}

const SIX_DAYS_NS = 6n * 24n * 3600n * 1_000_000_000n;

/**
 * Hedera: `GET /api/v1/contracts/results/logs` per filter (topic0, topic1, ...), keeping the filter's emitter. The
 * cursor is the consensus timestamp of the last log handed out: the Mirror Node ingests record files in order and all
 * logs of one transaction share its timestamp, so `timestamp=gt:<cursor>` never skips or repeats a log. Every filter
 * reads the same window, and when one stops at the page cap the call hands out only what every filter has fully read.
 */
export class MirrorLogSource implements LogSource {
  readonly label: string;
  readonly #o: MirrorLogSourceOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #cursor: bigint | null = null;
  #caughtUp = false;

  constructor(options: MirrorLogSourceOptions) {
    this.#o = options;
    this.label = options.label;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  get caughtUp(): boolean {
    return this.#caughtUp;
  }

  async next(): Promise<ChainLog[]> {
    const nowNs = BigInt(this.#now()) * 1_000_000n;
    if (this.#cursor === null) this.#cursor = nowNs - BigInt(this.#o.lookbackMs) * 1_000_000n;
    // Topic queries must span at most 7 days.
    if (nowNs - this.#cursor > SIX_DAYS_NS) this.#cursor = nowNs - SIX_DAYS_NS;
    const read: { ns: bigint; log: ChainLog }[] = [];
    // Everything up to `complete` has been read for every filter.
    let complete: bigint | null = null;
    for (const filter of this.#o.filters) {
      const { logs, through } = await this.#read(filter, this.#cursor, nowNs);
      read.push(...logs);
      if (through !== null && (complete === null || through < complete)) complete = through;
    }
    const out = (complete === null ? read : read.filter((r) => r.ns <= (complete as bigint))).sort((a, b) =>
      a.ns === b.ns ? a.log.logIndex - b.log.logIndex : a.ns < b.ns ? -1 : 1,
    );
    this.#caughtUp = complete === null;
    const end = complete ?? out.at(-1)?.ns;
    if (end !== undefined && end > this.#cursor) this.#cursor = end;
    return out.map((r) => r.log);
  }

  /** One filter over (cursor, now]. `through` is null when it read to the end, else the last fully read timestamp. */
  async #read(
    filter: LogFilter,
    cursor: bigint,
    nowNs: bigint,
  ): Promise<{ logs: { ns: bigint; log: ChainLog }[]; through: bigint | null }> {
    const base = this.#o.baseUrl.replace(/\/+$/, "");
    const params = new URLSearchParams();
    filter.topics.forEach((topic, i) => {
      if (topic === null) return;
      for (const t of Array.isArray(topic) ? topic : [topic]) params.append(`topic${i}`, t);
    });
    params.append("timestamp", `gt:${timestampOf(cursor)}`);
    params.append("timestamp", `lte:${timestampOf(nowNs)}`);
    params.set("order", "asc");
    params.set("limit", "100");
    const address = filter.address.toLowerCase();
    let path: string | null = `/api/v1/contracts/results/logs?${params}`;
    const seen: { ns: bigint; log: ChainLog | null }[] = [];
    for (let page = 0; path && page < (this.#o.maxPages ?? 50); page++) {
      const res = await this.#fetch(`${base}${path}`, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`mirror node ${res.status} for ${path.split("?")[0]}`);
      const body = (await res.json()) as { logs?: MirrorLog[]; links?: { next?: string | null } };
      for (const l of body.logs ?? []) {
        const ns = nanos(l.timestamp);
        seen.push({
          ns,
          log:
            l.address.toLowerCase() === address
              ? {
                  address: l.address as Address,
                  topics: l.topics as Hex[],
                  data: l.data as Hex,
                  blockNumber: l.block_number,
                  logIndex: l.index,
                  txHash: l.transaction_hash.slice(0, 66) as Hex,
                  timestampMs: Number(ns / 1_000_000n),
                }
              : null,
        });
      }
      path = body.links?.next ?? null;
    }
    const logs = seen.flatMap((s) => (s.log ? [{ ns: s.ns, log: s.log }] : []));
    if (!path) return { logs, through: null };
    // Stopped at the page cap with more to read: the last timestamp's transaction may continue on the next page, so
    // this filter is complete only up to the timestamp before it (or, if the cap held a single timestamp, up to it).
    const last = seen.at(-1)?.ns ?? cursor;
    const before = seen.filter((s) => s.ns < last).at(-1)?.ns;
    return { logs, through: before ?? last };
  }
}
