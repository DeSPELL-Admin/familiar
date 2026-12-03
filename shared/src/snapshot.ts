import type { ChainKey, ReferencePriceSource } from "./chains.ts";

/** 0x-prefixed hex string (addresses, pool ids, hashes). */
export type Hex = `0x${string}`;

/**
 * Integer values that can exceed Number.MAX_SAFE_INTEGER (sqrtPriceX96, liquidity, token amounts)
 * travel as base-10 strings so snapshots stay plain JSON.
 */
export type BigIntString = string;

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
  /** Price the pool is steered towards: Pyth on Hedera, mainnet history replay on Unichain. */
  reference: {
    source: ReferencePriceSource;
    price: number;
    /** ISO-8601 time of the reference price. */
    at: string;
  };
  /** Last-hour volume divided by the usual hourly volume (1 = normal). */
  volume1hRatio: number;
  /** 24-hour realized volatility as a fraction (0.031 = 3.1%). */
  volatility24h: number;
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
