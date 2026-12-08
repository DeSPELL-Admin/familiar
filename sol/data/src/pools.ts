/**
 * Mainnet pools and tokens whose CoinGecko data drives the scores (DES-963). Only data is read from mainnet; nothing
 * is sent there. Our own pool is on devnet (DES-962) and its volume is never used for scoring.
 */

export const SOLANA_NETWORK = "solana";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
export const JITOSOL_MINT = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";

/** CoinGecko coin ids for the coin endpoints (simple price, market chart, derivatives). */
export const COIN_IDS = {
  sol: "solana",
  jitoSol: "jito-staked-sol",
  jup: "jupiter-exchange-solana",
  usdc: "usd-coin",
} as const;

export interface PoolRef {
  network: string;
  address: string;
  dex: string;
  name: string;
  base: { symbol: string; mint: string };
  quote: { symbol: string; mint: string };
  /** The pool's own swap fee as a fraction (0.0004 = 0.04%), read from the Whirlpool account. */
  feeRate: number;
}

/**
 * Orca Whirlpool SOL/USDC on mainnet: the Orca SOL/USDC pool with the most volume on CoinGecko (about $79M a day,
 * 2026-12-08), tick spacing 4, fee 0.04% (fee_rate 400 in the Whirlpool account). Its trades stand in for flow on our
 * devnet SOL/USDC pool, which charges 0.30%; the scorer scales fees by the fee rate (DES-964).
 */
export const ORCA_SOL_USDC: PoolRef = {
  network: SOLANA_NETWORK,
  address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  dex: "orca",
  name: "SOL / USDC",
  base: { symbol: "SOL", mint: WSOL_MINT },
  quote: { symbol: "USDC", mint: USDC_MINT },
  feeRate: 0.0004,
};

/** Solana perp venues CoinGecko lists, read for SOL open interest and funding (DES-970 signals). */
export const SOLANA_PERP_EXCHANGES = [
  "hyperliquid",
  "drift_protocol",
  "gmx-perpetuals-v2-solana",
  "pacifica",
  "lighter",
] as const;
