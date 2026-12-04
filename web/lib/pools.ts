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

/**
 * Autonomy presets come from shared/src/policy.ts (DES-819), the table the server and the contracts' defaults use. A
 * preset only sets the highest tier the council can reach by results; every vault starts at Tier 0.
 */
export {
  DEFAULT_PRESET_ID,
  PRESETS,
  type Preset as AutonomyPreset,
  type PresetId,
  presetById,
} from "@familiar/shared";
