/**
 * Mainnet pools and tokens whose CoinGecko data drives the scores (DES-963). Only data is read from mainnet; nothing
 * is sent there. Our own pool is on devnet (DES-962) and its volume is never used for scoring.
 */

export const SOLANA_NETWORK = "solana";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
export const JITOSOL_MINT = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
/** Our devnet test USDC (sol/devnet/deployments/devnet.json): mint authority removed, no freeze authority. */
export const DEVNET_TEST_USDC_MINT = "8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT";
/**
 * Our devnet test JUP (DES-991, made by the DES-962 worker): classic SPL Token, 6 decimals, both authorities removed
 * after minting. Its pool is CjfmEj24…FXGP (JUP/USDC 0.20%). Read from the mint account on 2026-12-09
 * (src/fixtures/mint-devnet-jup.json); its deployment record lands as sol/devnet/deployments/jup-devnet.json.
 */
export const DEVNET_TEST_JUP_MINT = "4VkoTajARVFVcRVUP1iZbfhGieyuk5WxL65XmodVuLCb";
/** Our devnet test JitoSOL, minted by our devnet stake pool (sol/devnet/deployments/stake-devnet.json). */
export const DEVNET_TEST_JITOSOL_MINT = "8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c";

/** CoinGecko coin ids for the coin endpoints (simple price, market chart, derivatives). */
export const COIN_IDS = {
  sol: "solana",
  jitoSol: "jito-staked-sol",
  jup: "jupiter-exchange-solana",
  usdc: "usd-coin",
} as const;

export interface PoolToken {
  symbol: string;
  mint: string;
  /** The mint's decimals (SOL 9, USDC 6, JUP 6): prices, ticks and liquidity are scaled by them. */
  decimals: number;
}

export interface PoolRef {
  network: string;
  address: string;
  dex: string;
  name: string;
  /** Token A of the Whirlpool, the coin the vault prices: its CoinGecko id gives the reference price and the perps. */
  base: PoolToken & { coinId: string };
  /** Token B, USDC: prices are quote per base. */
  quote: PoolToken;
  /** The pool's own swap fee as a fraction (0.0004 = 0.04%), read from the Whirlpool account. */
  feeRate: number;
  /** Whirlpool tick spacing, read from the Whirlpool account. */
  tickSpacing: number;
}

/**
 * Orca Whirlpool SOL/USDC on mainnet, the pool whose data drives the scores: the Orca SOL/USDC pool with the most
 * volume on CoinGecko (about $79M a day and 80k trades, 2026-12-08), tick spacing 4, fee 0.04% (fee_rate 400).
 *
 * It does not share a fee tier with our devnet pool (0.20%, tick spacing 64, DES-962), and none can: on 2026-12-08
 * mainnet had 33 Orca SOL/USDC Whirlpools and none at 0.20%. The tick-spacing-64 ones charge 0.30% and are thin
 * (ORCA_SOL_USDC_TS64 below: $55k a day). Scores need the real flow and price path, so they read this pool and the
 * scorer prices that flow at this pool's own fee: fees as if our position sat here (DES-964).
 */
export const ORCA_SOL_USDC: PoolRef = {
  network: SOLANA_NETWORK,
  address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  dex: "orca",
  name: "SOL / USDC",
  base: { symbol: "SOL", mint: WSOL_MINT, decimals: 9, coinId: COIN_IDS.sol },
  quote: { symbol: "USDC", mint: USDC_MINT, decimals: 6 },
  feeRate: 0.0004,
  tickSpacing: 4,
};

/**
 * The busiest mainnet Orca SOL/USDC pool with our devnet pool's tick spacing (64), fee 0.30%: about $55k a day and
 * $176k of liquidity on 2026-12-08. Too thin to score with; kept for comparing range widths in the same ticks.
 */
export const ORCA_SOL_USDC_TS64: PoolRef = {
  network: SOLANA_NETWORK,
  address: "HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ",
  dex: "orca",
  name: "USDC / SOL",
  base: { symbol: "SOL", mint: WSOL_MINT, decimals: 9, coinId: COIN_IDS.sol },
  quote: { symbol: "USDC", mint: USDC_MINT, decimals: 6 },
  feeRate: 0.003,
  tickSpacing: 64,
};

/**
 * Orca Whirlpool JUP/USDC on mainnet, the pool whose data scores JUP/USDC vaults (DES-991): of the four mainnet Orca
 * JUP/USDC Whirlpools it has nearly all the trading (2026-12-09: about $52k a day, $34k of liquidity, 8.2k trades; the
 * 1%, 0.30% and 0.05% ones under $350 a day). Tick spacing 4, fee 0.04%; JUP is token A, both 6 decimals.
 *
 * It is thin, and that is the point of a long-tail vault: when its data runs short the council holds and says why.
 * Like the SOL pool, it does not share our devnet pool's fee tier (0.20%, tick spacing 64); scores read this one.
 */
export const ORCA_JUP_USDC: PoolRef = {
  network: SOLANA_NETWORK,
  address: "4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP",
  dex: "orca",
  name: "JUP / USDC",
  base: { symbol: "JUP", mint: JUP_MINT, decimals: 6, coinId: COIN_IDS.jup },
  quote: { symbol: "USDC", mint: USDC_MINT, decimals: 6 },
  feeRate: 0.0004,
  tickSpacing: 4,
};

/** The mainnet pools the agent scores with, by the vault's pool id (the web's `PoolId`). */
export const SCORING_POOLS = { "sol-usdc": ORCA_SOL_USDC, "jup-usdc": ORCA_JUP_USDC } as const;

/** Token decimals of a pool, A then B, for the tick and liquidity math (scoring/math.ts). */
export function poolDecimals(pool: PoolRef): { decimalsA: number; decimalsB: number } {
  return { decimalsA: pool.base.decimals, decimalsB: pool.quote.decimals };
}

/** Solana perp venues CoinGecko lists, read for SOL open interest and funding (DES-970 signals). */
export const SOLANA_PERP_EXCHANGES = [
  "hyperliquid",
  "drift_protocol",
  "gmx-perpetuals-v2-solana",
  "pacifica",
  "lighter",
] as const;
