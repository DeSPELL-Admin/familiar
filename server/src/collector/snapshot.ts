import type { ChainKey, Hex, PoolSnapshot, ReferencePrice } from "@familiar/shared";
import { keccak256, toHex } from "viem";
import type { MarketStats } from "./history.ts";

export type SnapshotBody = Omit<PoolSnapshot, "hash">;

/** JSON with object keys sorted at every level, so the same contents always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The snapshot hash written to HCS with every decision: keccak256 of the canonical JSON of every other field. Anyone
 * holding the snapshot JSON can recompute it.
 */
export function snapshotHash(body: SnapshotBody): Hex {
  return keccak256(toHex(canonicalJson(body)));
}

export interface SnapshotInput {
  chain: ChainKey;
  poolId: Hex;
  blockNumber: number;
  observedAtMs: number;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  price: number;
  reference: ReferencePrice;
  stats: MarketStats;
}

/** Rounds to 12 significant digits so float noise from the same inputs never changes the hash. */
function round(value: number): number {
  return Number.isFinite(value) ? Number(value.toPrecision(12)) : 0;
}

export function buildSnapshot(input: SnapshotInput): PoolSnapshot {
  const body: SnapshotBody = {
    chain: input.chain,
    poolId: input.poolId.toLowerCase() as Hex,
    blockNumber: input.blockNumber,
    observedAt: new Date(input.observedAtMs).toISOString(),
    sqrtPriceX96: input.sqrtPriceX96.toString(),
    tick: input.tick,
    liquidity: input.liquidity.toString(),
    price: round(input.price),
    reference: { source: input.reference.source, price: round(input.reference.price), at: input.reference.at },
    volume1hRatio: round(input.stats.volume1hRatio),
    volatility24h: round(input.stats.volatility24h),
    volatility1hRatio: round(input.stats.volatility1hRatio),
  };
  return { ...body, hash: snapshotHash(body) };
}
