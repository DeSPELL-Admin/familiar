/**
 * The collector's one log feed per chain. A single query covers the PoolManager `Swap` events (all our pools live in
 * one PoolManager, and each event carries the pool id, price, tick and liquidity) and the factory's `VaultCreated`
 * events (new vaults to watch). Unichain reads it with `eth_getLogs`; Hedera from the Mirror Node, which serves EVM logs
 * with their consensus timestamps.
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

export interface LogSource {
  /** Where the feed reads from, for status and logs ("eth_getLogs https://…", "mirror https://…"). */
  readonly label: string;
  /** New logs since the last call, oldest first. The first call backfills the configured look-back. */
  next(): Promise<ChainLog[]>;
}

/** The part of a viem public client the RPC source uses. */
export interface LogClient {
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getLogs(args: { address: Address[]; fromBlock: bigint; toBlock: bigint }): Promise<ViemLog[]>;
}

export interface RpcLogSourceOptions {
  client: LogClient;
  /** PoolManager and, when known, the vault factory. */
  addresses: Address[];
  /** Blocks to read back on the first call (Unichain: ~1 s blocks, so 3,600 is an hour of wall time). */
  lookbackBlocks: number;
  /** Largest block range per eth_getLogs call. */
  maxRange: number;
  label: string;
}

/** Unichain: `eth_getLogs` over the PoolManager and factory, in block ranges, following the chain head. */
export class RpcLogSource implements LogSource {
  readonly label: string;
  readonly #o: RpcLogSourceOptions;
  #cursor: bigint | null = null;
  readonly #topics = new Set([SWAP_TOPIC, VAULT_CREATED_TOPIC]);

  constructor(options: RpcLogSourceOptions) {
    this.#o = options;
    this.label = options.label;
  }

  async next(): Promise<ChainLog[]> {
    const head = await this.#o.client.getBlockNumber();
    if (this.#cursor === null) {
      const back = BigInt(this.#o.lookbackBlocks);
      this.#cursor = head > back ? head - back : 0n;
    }
    const out: ChainLog[] = [];
    let cursor: bigint = this.#cursor;
    const range = BigInt(this.#o.maxRange);
    while (cursor < head) {
      const from: bigint = cursor + 1n;
      const to: bigint = head - from + 1n > range ? from + range - 1n : head;
      const logs = await this.#o.client.getLogs({ address: this.#o.addresses, fromBlock: from, toBlock: to });
      const relevant = logs.filter((l) => this.#topics.has((l.topics[0] ?? "0x").toLowerCase() as Hex));
      out.push(...(await this.#withTimes(relevant)));
      // Advance only after the range is read: a failed call retries the same range next time.
      cursor = to;
      this.#cursor = cursor;
    }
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
  addresses: Address[];
  /** How far back the first call reads, ms. The Mirror Node allows at most 7 days with topic filters. */
  lookbackMs: number;
  /** Pages (100 logs each) per call, so a long backfill cannot hold one poll forever. */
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
 * Hedera: `GET /api/v1/contracts/results/logs` with topic0 = Swap or VaultCreated, filtered to our PoolManager and
 * factory. The cursor is the consensus timestamp of the last log seen: the Mirror Node ingests record files in order and
 * all logs of one transaction share its timestamp, so `timestamp=gt:<cursor>` never skips or repeats a log.
 */
export class MirrorLogSource implements LogSource {
  readonly label: string;
  readonly #o: MirrorLogSourceOptions;
  readonly #addresses: Set<string>;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #cursor: bigint | null = null;

  constructor(options: MirrorLogSourceOptions) {
    this.#o = options;
    this.label = options.label;
    this.#addresses = new Set(options.addresses.map((a) => a.toLowerCase()));
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  async next(): Promise<ChainLog[]> {
    const nowNs = BigInt(this.#now()) * 1_000_000n;
    if (this.#cursor === null) this.#cursor = nowNs - BigInt(this.#o.lookbackMs) * 1_000_000n;
    // Topic queries must span at most 7 days.
    if (nowNs - this.#cursor > SIX_DAYS_NS) this.#cursor = nowNs - SIX_DAYS_NS;
    const base = this.#o.baseUrl.replace(/\/+$/, "");
    const params = new URLSearchParams();
    params.append("topic0", SWAP_TOPIC);
    params.append("topic0", VAULT_CREATED_TOPIC);
    params.append("timestamp", `gt:${timestampOf(this.#cursor)}`);
    params.append("timestamp", `lte:${timestampOf(nowNs)}`);
    params.set("order", "asc");
    params.set("limit", "100");
    let path: string | null = `/api/v1/contracts/results/logs?${params}`;
    const seen: { ns: bigint; log: ChainLog | null }[] = [];
    for (let page = 0; path && page < (this.#o.maxPages ?? 50); page++) {
      const res = await this.#fetch(`${base}${path}`, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`mirror node ${res.status} for ${path.split("?")[0]}`);
      const body = (await res.json()) as { logs?: MirrorLog[]; links?: { next?: string | null } };
      for (const l of body.logs ?? []) {
        const ns = nanos(l.timestamp);
        const ours = this.#addresses.has(l.address.toLowerCase());
        seen.push({
          ns,
          log: ours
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
    // Stopped at the page cap with more to read: drop the last timestamp (its transaction may continue on the next
    // page) and resume after the one before it.
    const last = seen.at(-1)?.ns;
    const complete = path && last !== undefined ? seen.filter((s) => s.ns < last) : seen;
    const end = complete.at(-1)?.ns;
    if (end !== undefined) this.#cursor = end;
    return complete.flatMap((s) => (s.log ? [s.log] : []));
  }
}
