import type { ChainKey, ReferencePriceSource } from "./chains.ts";

/** 0x-prefixed hex string (addresses, pool ids, hashes). */
export type Hex = `0x${string}`;

/**
 * Integer values that can exceed Number.MAX_SAFE_INTEGER (sqrtPriceX96, liquidity, token amounts)
 * travel as base-10 strings so snapshots stay plain JSON.
 */
export type BigIntString = string;

/**
 * The price a pool is steered towards (decision dec-2026-12-03-020), as quote per base (USD per ETH, USD per HBAR), the
 * way the replayer reports it. That is PoolSnapshot.price when the base asset is currency0, and 1 / PoolSnapshot.price
 * when it is currency1 (the address order decides).
 */
export interface ReferencePrice {
  source: ReferencePriceSource;
  price: number;
  /**
   * ISO-8601 time of the price. Pyth: its publishTime. Mainnet replay: the original mainnet minute being replayed
   * (replay runs 30x faster than that history, see ReplayerChainStatus.replay).
   */
  at: string;
}

/**
 * What the price replayer is doing on one chain. Served at GET /replay.
 * "paused" means it stopped swapping on purpose (stale or unreachable Pyth, failed swap) and says why.
 */
export interface ReplayerChainStatus {
  chain: ChainKey;
  state: "off" | "following" | "paused";
  /** Why the replayer is off or paused. */
  reason?: string;
  reference?: ReferencePrice;
  /** Our pool's price at the last step, same unit as the reference. */
  poolPrice?: number;
  lastSwapTx?: Hex;
  /** Hedera only: the last Pyth `updatePriceFeeds` transaction sent before a swap. */
  lastPythUpdateTx?: Hex;
  /** Unichain only: position in the recorded history. */
  replay?: {
    /** Recorded minutes per wall-clock minute (30 = 1 minute every 2 seconds). */
    speed: number;
    /** Minute index in the record and the record length. */
    minute: number;
    totalMinutes: number;
    /** Completed passes over the replayed week. */
    pass: number;
  };
  /** ISO-8601 time of the last step. */
  updatedAt: string;
}

/**
 * One pool at one moment, in the same shape on every chain.
 * The collector builds it once per pool; agents and the scorer read only this, never the chain directly.
 */
export interface PoolSnapshot {
  chain: ChainKey;
  /** Uniswap v4 PoolId (bytes32). */
  poolId: Hex;
  blockNumber: number;
  /** ISO-8601 time the snapshot was taken. */
  observedAt: string;
  sqrtPriceX96: BigIntString;
  tick: number;
  liquidity: BigIntString;
  /** Human price of token1 per token0, derived from sqrtPriceX96. */
  price: number;
  /** Price the pool is steered towards: Pyth on Hedera, mainnet history replay on Unichain. Quote per base. */
  reference: ReferencePrice;
  /** Last-hour volume divided by the usual hourly volume (1 = normal). */
  volume1hRatio: number;
  /** 24-hour realized volatility as a fraction (0.031 = 3.1%). */
  volatility24h: number;
  /**
   * Last-hour realized volatility divided by the usual hourly realized volatility (1 = normal). With volume1hRatio it is
   * the "sudden market change" wake signal (2 = twice normal).
   */
  volatility1hRatio: number;
  /** Hash of the snapshot contents; written to HCS with every decision. */
  hash: Hex;
}

/** One vault's position, read against a pool snapshot. */
export interface VaultPositionView {
  chain: ChainKey;
  vault: Hex;
  poolId: Hex;
  tickLower: number;
  tickUpper: number;
  /** Prices at the range edges, in the same unit as PoolSnapshot.price. */
  priceRange: [lower: number, upper: number];
  inRange: boolean;
  /** Distance to the nearest range edge as a fraction of price (0.006 = 0.6%). */
  toEdge: number;
  feesEarnedUsd: number;
  /** PoolSnapshot.hash this view was computed from. */
  snapshotHash: Hex;
}
