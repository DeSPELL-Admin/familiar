/**
 * One chain's collector (docs/plan.md "In order", step 1-2): reads the chain's single log feed, keeps each allowed
 * pool's price, tick, liquidity and swap history, and turns them into PoolSnapshots (same shape on both chains, with a
 * hash). It also learns new vaults from the factory's VaultCreated events. Agents and the scorer read only snapshots.
 */
import type { ChainKey, Hex, PoolSnapshot, ReferencePrice } from "@familiar/shared";
import type { Address } from "viem";
import type { HourlyBar } from "../agents/ports.ts";
import type { BaseCurrency } from "../replayer/pool-math.ts";
import { sqrtPriceX96ToPrice } from "../replayer/pool-math.ts";
import { type ReadClient, readPoolState } from "./chain.ts";
import { PoolHistory } from "./history.ts";
import { type ChainLog, decodeCollectorLog, type LogSource, type SwapLog } from "./logs.ts";
import { buildSnapshot } from "./snapshot.ts";

export interface WatchedPool {
  poolId: Hex;
  decimals0: number;
  decimals1: number;
  /** Which currency the reference price is quoted for; the other one is the USD-like quote token. */
  base: BaseCurrency;
}

/** The reference price a snapshot carries (DES-821 replayer: mainnet replay on Unichain, Chainlink on Hedera). */
export interface ReferenceSource {
  read(chain: ChainKey, poolId: Hex): ReferencePrice | null;
}

export interface ChainCollectorOptions {
  chain: ChainKey;
  poolManager: Address;
  /** Vault factory: its VaultCreated events add vaults on our pools. */
  factory?: Address;
  /** Vaults to watch from the start (deploy record demoVault, configured list). */
  vaults?: Address[];
  /**
   * Cap on vaults learned from VaultCreated events; past it they are logged and ignored. Default 50. Configured vaults
   * (`vaults`) do not count and are always watched, so a flood of new vaults cannot push them out.
   */
  maxVaults?: number;
  source: LogSource;
  /**
   * Reads the factory's older VaultCreated logs (further back than `source`'s look-back), a little per poll, so vaults
   * created before a restart are watched again. Done once it has caught up.
   */
  discovery?: LogSource;
  client: ReadClient;
  reference: ReferenceSource;
  /**
   * Pool time per wall-clock time: 1 on Hedera, the replay speed on Unichain (30: one pool hour every 2 minutes).
   * Volume and volatility windows are measured in pool time.
   */
  timeScale: number;
  /** Wall ms the first log read goes back (the source's look-back); swap history is complete from then. */
  lookbackMs: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface PoolState {
  watch: WatchedPool;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Block of the state above. */
  block: number;
  /** Block of the last swap seen (0 if none). */
  lastSwapBlock: number;
  /** Wall ms of the last swap seen. */
  lastSwapAt: number | null;
  history: PoolHistory;
  snapshot: PoolSnapshot | null;
  /**
   * Wall ms of the latest snapshot taken at each recent block (at most SEEN_BLOCKS), so a meeting that reads its
   * hourly bars after newer snapshots still ends them at its own snapshot.
   */
  seenAt: Map<number, number>;
  /** Why there is no snapshot, when there is none. */
  waiting?: string;
}

/** Snapshot blocks remembered per pool for `hourly`: at most one snapshot per poll, so at least ~17 min on Unichain. */
const SEEN_BLOCKS = 512;

export interface CollectorPoolStatus {
  poolId: Hex;
  snapshot: PoolSnapshot | null;
  waiting?: string;
  lastSwapBlock: number;
  /** Wall-clock seconds from the last swap's block time to the snapshot that included it. */
  lastSwapLagSec: number | null;
  swapsInHistory: number;
}

export interface CollectorStatus {
  chain: ChainKey;
  state: "starting" | "running" | "error";
  reason?: string;
  source: string;
  pools: CollectorPoolStatus[];
  vaults: Address[];
}

/** Calls `start` makes to read a long backfill before it gives up and lets `poll` read the rest. */
const MAX_BACKFILL_PARTS = 20;

/**
 * How far behind the start of a caught-up read its swaps are taken to be complete: blocks carry whole-second times and
 * the Mirror Node lists a transaction a few seconds after consensus.
 */
export const READ_SLACK_MS = 15_000;

/** A pool's swaps between two wall-clock times, for the scorer (DES-828). Times in wall ms. */
export type PoolPath =
  | {
      status: "ok";
      startPrice: number;
      points: { t: number; price: number; volumeUsd: number; liquidity: bigint | null }[];
    }
  | { status: "wait"; reason: string }
  | { status: "missing"; reason: string };

export class ChainCollector {
  readonly chain: ChainKey;
  readonly #o: ChainCollectorOptions;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #pools = new Map<string, PoolState>();
  readonly #vaults = new Set<string>();
  #discovered = 0;
  #discoveryDone = false;
  #state: CollectorStatus["state"] = "starting";
  #reason: string | undefined;
  #lastSwapLagSec = new Map<string, number>();
  #lastLogged = new Map<string, number>();
  #pendingLogs = new Map<string, number>();
  /** True once `start` read the backfill to the end and applied it. */
  #started = false;
  /** Backfill parts read so far: the feed's cursor moved past them, so a failed `start` keeps them for its retry. */
  #backfill: ChainLog[] = [];
  /** Wall ms up to which every swap has been applied (0 until the backfill is read). */
  #readThrough = 0;

  constructor(options: ChainCollectorOptions) {
    this.chain = options.chain;
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.log(`[collector:${options.chain}] ${message}`));
    for (const vault of options.vaults ?? []) this.#vaults.add(vault.toLowerCase());
  }

  /** Pool time (ms) at a wall-clock time. */
  poolTime(wallMs: number): number {
    return wallMs * this.#o.timeScale;
  }

  /** Pools read and the backfill applied: snapshots and wake checks can run. */
  get started(): boolean {
    return this.#started;
  }

  /**
   * Reads every allowed pool's state once (StateView-style) and backfills the look-back from the log feed. `poll`
   * follows the feed from there. When it throws it can be called again: pools already read and backfill parts already
   * read are kept, and the feed goes on from where it stopped.
   */
  async start(pools: WatchedPool[]): Promise<void> {
    const now = this.#now();
    const readStart = now;
    for (const watch of pools) {
      const key = watch.poolId.toLowerCase();
      if (this.#pools.has(key)) continue;
      const state = await readPoolState(this.#o.client, this.#o.poolManager, watch.poolId);
      const price = sqrtPriceX96ToPrice(state.sqrtPriceX96, watch.decimals0, watch.decimals1);
      this.#pools.set(key, {
        watch,
        sqrtPriceX96: state.sqrtPriceX96,
        tick: state.tick,
        liquidity: state.liquidity,
        block: state.blockNumber,
        lastSwapBlock: 0,
        lastSwapAt: null,
        history: new PoolHistory(this.poolTime(now - this.#o.lookbackMs), price),
        snapshot: null,
        seenAt: new Map(),
      });
      this.#log(`watching pool ${key} from block ${state.blockNumber}, price ${price.toPrecision(6)}`);
    }
    // The look-back backfill, read to the head (a long one comes in parts). The earliest backfilled swap's price stands
    // in for the price at its start.
    this.#backfill.push(...(await this.#o.source.next()));
    for (let part = 1; !this.#o.source.caughtUp && part < MAX_BACKFILL_PARTS; part++) {
      this.#backfill.push(...(await this.#o.source.next()));
    }
    const logs = this.#backfill;
    this.#backfill = [];
    const firstSwap = new Map<string, number>();
    for (const log of logs) {
      const event = decodeCollectorLog(log);
      if (event?.kind !== "swap" || firstSwap.has(event.poolId)) continue;
      const pool = this.#pools.get(event.poolId);
      if (pool)
        firstSwap.set(
          event.poolId,
          sqrtPriceX96ToPrice(event.sqrtPriceX96, pool.watch.decimals0, pool.watch.decimals1),
        );
    }
    for (const [poolId, price] of firstSwap) this.#pools.get(poolId)?.history.setAnchor(price);
    this.#apply(logs, { backfill: true });
    if (this.#o.source.caughtUp) this.#readThrough = readStart - READ_SLACK_MS;
    this.#started = true;
    this.#state = "running";
    this.#reason = undefined;
  }

  /** Reads new logs and updates snapshots of pools that swapped; then a part of the older vault scan, if any is left. */
  async poll(): Promise<number> {
    const readStart = this.#now();
    const logs = await this.#o.source.next();
    this.#state = "running";
    this.#reason = undefined;
    this.#apply(logs, { backfill: false });
    if (this.#o.source.caughtUp) this.#readThrough = Math.max(this.#readThrough, readStart - READ_SLACK_MS);
    await this.#discover();
    return logs.length;
  }

  async #discover(): Promise<void> {
    const discovery = this.#o.discovery;
    if (!discovery || this.#discoveryDone) return;
    try {
      const logs = await discovery.next();
      this.#apply(
        logs.filter((log) => decodeCollectorLog(log)?.kind === "vault-created"),
        { backfill: true },
      );
      if (discovery.caughtUp) {
        this.#discoveryDone = true;
        this.#log(`older vaults scanned (${discovery.label}); watching ${this.#vaults.size} vaults`);
      }
    } catch (error) {
      // Retried next poll; the live feed is unaffected.
      this.#log(`older vault scan: ${(error as Error).message.split("\n")[0]}`);
    }
  }

  fail(reason: string): void {
    this.#state = "error";
    this.#reason = reason;
  }

  #apply(logs: ChainLog[], { backfill }: { backfill: boolean }): void {
    const touched = new Map<string, number>();
    for (const log of logs) {
      const event = decodeCollectorLog(log);
      if (!event) continue;
      if (event.kind === "vault-created") {
        if (log.address.toLowerCase() !== this.#o.factory?.toLowerCase()) continue;
        if (!this.#pools.has(event.poolId)) continue;
        if (this.#vaults.has(event.vault.toLowerCase())) continue;
        if (this.#discovered >= (this.#o.maxVaults ?? 50)) {
          this.#log(`vault ${event.vault} not watched: ${this.#discovered} new vaults already (COLLECTOR_MAX_VAULTS)`);
          continue;
        }
        this.#discovered++;
        this.#vaults.add(event.vault.toLowerCase());
        this.#log(`new vault ${event.vault} on pool ${event.poolId} (preset ${event.tierCeiling})`);
        continue;
      }
      if (log.address.toLowerCase() !== this.#o.poolManager.toLowerCase()) continue;
      const pool = this.#pools.get(event.poolId);
      if (!pool) continue; // not on the allow-list
      this.#applySwap(pool, event);
      touched.set(event.poolId, (touched.get(event.poolId) ?? 0) + 1);
    }
    for (const [poolId, count] of touched) {
      const pool = this.#pools.get(poolId);
      if (!pool) continue;
      this.#rebuild(pool);
      if (!backfill && pool.snapshot && pool.lastSwapAt !== null) {
        this.#lastSwapLagSec.set(poolId, (this.#now() - pool.lastSwapAt) / 1000);
      }
      if (backfill) {
        this.#log(`backfilled ${count} swaps for ${poolId}`);
      } else {
        this.#logSnapshot(pool, count);
      }
    }
  }

  #applySwap(pool: PoolState, swap: SwapLog): void {
    const { watch } = pool;
    const price = sqrtPriceX96ToPrice(swap.sqrtPriceX96, watch.decimals0, watch.decimals1);
    // Volume in USD: the quote side of the swap (the currency that is not the base).
    const quoteRaw = watch.base === "currency0" ? swap.amount1 : swap.amount0;
    const quoteDecimals = watch.base === "currency0" ? watch.decimals1 : watch.decimals0;
    const volumeUsd = Number(quoteRaw < 0n ? -quoteRaw : quoteRaw) / 10 ** quoteDecimals;
    pool.history.add({
      t: this.poolTime(swap.log.timestampMs),
      price,
      volumeUsd,
      block: swap.log.blockNumber,
      liquidity: swap.liquidity,
    });
    if (swap.log.blockNumber >= pool.block) {
      pool.sqrtPriceX96 = swap.sqrtPriceX96;
      pool.tick = swap.tick;
      pool.liquidity = swap.liquidity;
      pool.block = swap.log.blockNumber;
    }
    if (swap.log.blockNumber >= pool.lastSwapBlock) {
      pool.lastSwapBlock = swap.log.blockNumber;
      pool.lastSwapAt = swap.log.timestampMs;
    }
  }

  #rebuild(pool: PoolState): void {
    const now = this.#now();
    const reference = this.#o.reference.read(this.chain, pool.watch.poolId);
    if (!reference) {
      pool.snapshot = null;
      pool.waiting = "no reference price yet (replayer off or no Chainlink/replay price)";
      return;
    }
    const poolNow = this.poolTime(now);
    pool.history.prune(poolNow);
    delete pool.waiting;
    pool.snapshot = buildSnapshot({
      chain: this.chain,
      poolId: pool.watch.poolId,
      blockNumber: pool.block,
      observedAtMs: now,
      sqrtPriceX96: pool.sqrtPriceX96,
      tick: pool.tick,
      liquidity: pool.liquidity,
      price: sqrtPriceX96ToPrice(pool.sqrtPriceX96, pool.watch.decimals0, pool.watch.decimals1),
      reference,
      stats: pool.history.stats(poolNow),
    });
    pool.seenAt.delete(pool.block);
    pool.seenAt.set(pool.block, now);
    for (const block of pool.seenAt.keys()) {
      if (pool.seenAt.size <= SEEN_BLOCKS) break;
      pool.seenAt.delete(block);
    }
  }

  /** Logs a snapshot update; on busy pools at most once a minute, with the number of swaps folded in. */
  #logSnapshot(pool: PoolState, swaps: number): void {
    const key = pool.watch.poolId.toLowerCase();
    const now = this.#now();
    const pending = (this.#pendingLogs.get(key) ?? 0) + swaps;
    if (now - (this.#lastLogged.get(key) ?? 0) < 60_000) {
      this.#pendingLogs.set(key, pending);
      return;
    }
    this.#lastLogged.set(key, now);
    this.#pendingLogs.delete(key);
    const s = pool.snapshot;
    if (!s) {
      this.#log(`pool ${key}: ${pending} swap(s), no snapshot: ${pool.waiting}`);
      return;
    }
    const lag = this.#lastSwapLagSec.get(key);
    this.#log(
      `snapshot ${key.slice(0, 10)}… block ${s.blockNumber} price ${s.price.toPrecision(6)} tick ${s.tick} ` +
        `vol1h ${s.volume1hRatio.toFixed(2)}x volat1h ${s.volatility1hRatio.toFixed(2)}x ` +
        `hash ${s.hash.slice(0, 10)}… (${pending} swap(s), ${lag?.toFixed(1)} s after the last swap)`,
    );
  }

  /**
   * The pool's snapshot as of now: re-reads the pool state at the chain head (liquidity can change without a swap)
   * and recomputes the market numbers, so a quiet pool's snapshot is never older than one wake check.
   */
  async refresh(poolId: Hex): Promise<PoolSnapshot | null> {
    const pool = this.#pools.get(poolId.toLowerCase());
    if (!pool) return null;
    const state = await readPoolState(this.#o.client, this.#o.poolManager, pool.watch.poolId);
    if (state.blockNumber >= pool.block) {
      pool.sqrtPriceX96 = state.sqrtPriceX96;
      pool.tick = state.tick;
      pool.liquidity = state.liquidity;
      pool.block = state.blockNumber;
    }
    this.#rebuild(pool);
    return pool.snapshot;
  }

  /**
   * The pool's swaps in the wall-clock span (from, to] and the price at `from`, for scoring a decision against the
   * prices that actually passed. "wait" until the feed has read past `to`; "missing" when the history no longer (or
   * never did) cover `from` (it keeps about a day of pool time). Swaps in blocks up to `afterBlock` count only toward
   * the starting price (see `PoolHistory.between`).
   */
  swapPath(poolId: Hex, from: number, to: number, afterBlock?: bigint): PoolPath {
    const pool = this.#pools.get(poolId.toLowerCase());
    if (!pool) return { status: "missing", reason: `pool ${poolId} is not watched on ${this.chain}` };
    if (this.#readThrough < to) {
      return { status: "wait", reason: `${this.chain} swaps read up to ${new Date(this.#readThrough).toISOString()}` };
    }
    const span = pool.history.between(
      this.poolTime(from),
      this.poolTime(to),
      afterBlock === undefined ? undefined : Number(afterBlock),
    );
    if (!span)
      return { status: "missing", reason: `${this.chain} swap history starts after ${new Date(from).toISOString()}` };
    const scale = this.#o.timeScale;
    return {
      status: "ok",
      startPrice: span.startPrice,
      points: span.points.map((p) => ({
        t: p.t / scale,
        price: p.price,
        volumeUsd: p.volumeUsd,
        liquidity: p.liquidity ?? null,
      })),
    };
  }

  /**
   * The council's hourly bars (`PoolData.hourly`), oldest first: pool hours ending when the latest snapshot at
   * `atBlock` was taken (it is remembered for the last SEEN_BLOCKS snapshots, so newer snapshots taken during a
   * meeting do not move the end; an older block ends at now), from swaps in blocks up to `atBlock` only. The history
   * keeps about a day of pool time, so there are at most ~26 bars. `t` is the wall-clock end of each pool hour.
   */
  hourly(poolId: Hex, hours: number, atBlock: number): HourlyBar[] {
    const pool = this.#pools.get(poolId.toLowerCase());
    if (!pool) throw new Error(`pool ${poolId} is not watched on ${this.chain}`);
    const end = pool.seenAt.get(atBlock) ?? this.#now();
    const scale = this.#o.timeScale;
    return pool.history.hourly(this.poolTime(end), hours, atBlock).map((b) => ({
      t: new Date(b.end / scale).toISOString(),
      price: b.price,
      volumeUsd: b.volumeUsd,
      block: b.block,
    }));
  }

  snapshot(poolId: Hex): PoolSnapshot | null {
    return this.#pools.get(poolId.toLowerCase())?.snapshot ?? null;
  }

  lastSwapBlock(poolId: Hex): number {
    return this.#pools.get(poolId.toLowerCase())?.lastSwapBlock ?? 0;
  }

  poolIds(): Hex[] {
    return [...this.#pools.values()].map((p) => p.watch.poolId);
  }

  vaults(): Address[] {
    return [...this.#vaults] as Address[];
  }

  status(): CollectorStatus {
    const status: CollectorStatus = {
      chain: this.chain,
      state: this.#state,
      source: this.#o.source.label,
      pools: [...this.#pools.values()].map((p) => {
        const key = p.watch.poolId.toLowerCase();
        const entry: CollectorPoolStatus = {
          poolId: p.watch.poolId,
          snapshot: p.snapshot,
          lastSwapBlock: p.lastSwapBlock,
          lastSwapLagSec: this.#lastSwapLagSec.get(key) ?? null,
          swapsInHistory: p.history.size,
        };
        if (p.waiting) entry.waiting = p.waiting;
        return entry;
      }),
      vaults: this.vaults(),
    };
    if (this.#reason) status.reason = this.#reason;
    return status;
  }
}
