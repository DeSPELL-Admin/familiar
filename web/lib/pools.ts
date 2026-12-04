import type { ChainKey } from "@familiar/shared";

export type TokenSymbol = "ETH" | "HBAR" | "USDC";

/** One pool a user can open a vault on. */
export interface PoolOption {
  id: "eth-usdc" | "hbar-usdc";
  chain: ChainKey;
  token0: TokenSymbol;
  token1: TokenSymbol;
  /** Pool fee as a fraction (0.003 = 0.30%). */
  fee: number;
  /** Current price, token1 per token0. */
  price: number;
  /** Decimals for range edges. */
  priceDecimals: number;
  /** Decimals for token0 amounts. */
  amountDecimals: number;
  feeApr7d: number;
  volume24hUsd: number;
  tvlUsd: number;
}

/**
 * The two testnet pools. Price and pool stats are sample values until the collector and price replayer
 * (DES-821) serve them; the server endpoint will return this same shape.
 */
export const POOLS: readonly PoolOption[] = [
  {
    id: "eth-usdc",
    chain: "unichain-sepolia",
    token0: "ETH",
    token1: "USDC",
    fee: 0.003,
    price: 1987.4,
    priceDecimals: 0,
    amountDecimals: 4,
    feeApr7d: 0.184,
    volume24hUsd: 4_210_000,
    tvlUsd: 12_800_000,
  },
  {
    id: "hbar-usdc",
    chain: "hedera-testnet",
    token0: "HBAR",
    token1: "USDC",
    fee: 0.003,
    price: 0.2814,
    priceDecimals: 4,
    amountDecimals: 2,
    feeApr7d: 0.249,
    volume24hUsd: 860_000,
    tvlUsd: 2_300_000,
  },
];

export function poolById(id: string): PoolOption | undefined {
  return POOLS.find((p) => p.id === id);
}

export type PresetId = 0 | 1 | 2 | 3;

/**
 * Autonomy presets. Temporary copy of the shape DES-819 adds as shared/src/policy.ts (TierPolicy, PRESETS,
 * DEFAULT_PRESET_ID, presetById); switch to that import once it is merged. A preset only sets the highest tier the council can reach by results; every vault starts at Tier 0.
 * Numbers are the plan's first defaults (small on purpose so tier changes show in the demo).
 */
export interface AutonomyPreset {
  id: PresetId;
  name: string;
  /** Share of the vault the council may move alone per move at this tier. */
  share: number;
  /** Max range shift per move, in multiples of the range width. */
  maxShift: number | null;
  /** Minutes between moves made alone. */
  cooldownMin: number | null;
}

export const PRESETS: readonly AutonomyPreset[] = [
  { id: 0, name: "Ask me every time", share: 0, maxShift: null, cooldownMin: null },
  { id: 1, name: "Small moves", share: 0.1, maxShift: 1, cooldownMin: 30 },
  { id: 2, name: "Medium moves", share: 0.25, maxShift: 2, cooldownMin: 15 },
  { id: 3, name: "Big moves", share: 0.5, maxShift: 4, cooldownMin: 5 },
];

/** Issue DES-827: the preset defaults to the middle one. */
export const DEFAULT_PRESET_ID: PresetId = 2;

export function presetById(id: PresetId): AutonomyPreset {
  const p = PRESETS[id];
  if (!p) throw new Error(`unknown preset ${id}`);
  return p;
}
