/**
 * Our devnet pieces (sol/devnet, DES-962/968/991), read only: our SOL/USDC and JUP/USDC Whirlpools (the pools the
 * agent runs vaults on, and the demo vault's price), and the test JitoSOL stake pool's ratio (the StakePool port).
 * Nothing here sends a transaction.
 *
 * Until the vault program client lands (DES-961), the vault is the in-memory demo vault. With real data it takes the
 * devnet pool's price on every read, so the pool price the council checks against CoinGecko is a real one (the pool's
 * bot keeps it near CoinGecko's). Its holdings stay the demo's, scaled once to that price.
 */
import {
  COIN_IDS,
  DEVNET_TEST_JITOSOL_MINT,
  getWhirlpoolState,
  ORCA_SOL_USDC,
  type PoolRef,
  type RpcFetch,
  SOLANA_NETWORK,
  WSOL_MINT,
} from "@familiar/sol-data";
import { createStakePoolReader, readDeployment, resolveCluster } from "@familiar/sol-devnet";
import { JUP_USDC, type PoolProfile, pairFromPool, SOL_USDC } from "./pairs.ts";
import { ORCA_JUP_USDC, readJupDeployment } from "./pending-deps.ts";
import type { StakePool, VaultState } from "./ports.ts";

/** The devnet SOL/USDC pool from sol/devnet's record, as sol/data's Whirlpool reader takes it; null before setup ran. */
export function devnetPoolRef(): PoolRef | null {
  const d = readDeployment("devnet");
  if (!d) return null;
  return {
    network: SOLANA_NETWORK,
    address: d.pool,
    dex: "orca",
    name: "SOL / USDC (devnet)",
    base: { symbol: "SOL", mint: d.solMint, decimals: SOL_USDC.decimals.base, coinId: SOL_USDC.coinId },
    quote: { symbol: "USDC", mint: d.usdcMint, decimals: d.usdcDecimals },
    feeRate: d.feeRate / 1_000_000,
    tickSpacing: d.tickSpacing,
  };
}

/** The devnet JUP/USDC pool from sol/devnet's record (DES-991); null before its setup ran. */
export function devnetJupPoolRef(): PoolRef | null {
  const d = readJupDeployment("devnet");
  if (!d) return null;
  return {
    network: SOLANA_NETWORK,
    address: d.pool,
    dex: "orca",
    name: "JUP / USDC (devnet)",
    base: { symbol: "JUP", mint: d.jupMint, decimals: d.jupDecimals, coinId: JUP_USDC.coinId },
    quote: { symbol: "USDC", mint: d.usdcMint, decimals: d.usdcDecimals },
    feeRate: d.feeRate / 1_000_000,
    tickSpacing: d.tickSpacing,
  };
}

/**
 * The pools the agent runs vaults on (DES-991): each of our devnet pools whose record exists, with the mainnet pool of
 * the same Whirlpool model its scoring reads. JUP/USDC's mainnet pool is thin (about $34k of liquidity): when its
 * candles fall short the scoring tools fail and the meeting holds, saying so.
 */
export function devnetProfiles(): PoolProfile[] {
  const out: PoolProfile[] = [];
  const sol = devnetPoolRef();
  if (sol) out.push({ pair: pairFromPool(SOL_USDC.id, sol), pool: sol, scoringPool: ORCA_SOL_USDC });
  const jup = devnetJupPoolRef();
  if (jup) out.push({ pair: pairFromPool(JUP_USDC.id, jup), pool: jup, scoringPool: ORCA_JUP_USDC });
  return out;
}

/**
 * The mints a vault on our devnet pool holds (the base, test USDC, and test JitoSOL on the SOL pool only): what the
 * token check reads.
 */
export function devnetMints(pool: PoolRef): VaultState["mints"] {
  const sol = pool.base.mint === WSOL_MINT;
  return { sol: pool.base.mint, usdc: pool.quote.mint, jitoSol: sol ? DEVNET_TEST_JITOSOL_MINT : null };
}

export interface PoolPrice {
  price: number;
  readAt: string;
}

/** Reads the pool's price (USDC per base token) from its Whirlpool account on every call. */
export function poolPriceReader(options: {
  pool: PoolRef;
  rpcUrl?: string;
  fetch?: RpcFetch;
  now?: () => number;
}): () => Promise<PoolPrice> {
  const rpcUrl = options.rpcUrl ?? resolveCluster("devnet").rpcUrl;
  return async () => {
    const state = await getWhirlpoolState({
      pool: options.pool,
      rpcUrl,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    return { price: state.price, readAt: state.readAt };
  };
}

/** The test JitoSOL stake pool (sol/devnet's record), read from the devnet chain. */
export function devnetStakePool(): StakePool {
  return createStakePoolReader({ cluster: "devnet" });
}

/**
 * The demo vault moved to `price`: the range keeps its distance from the price, SOL amounts stay, USDC and the USD
 * figures scale with the price, so the vault keeps its shape.
 */
export function vaultAtPrice(vault: VaultState, price: number): VaultState {
  const k = price / vault.price;
  const out = structuredClone(vault);
  out.price = price;
  out.range = { lower: vault.range.lower * k, upper: vault.range.upper * k };
  out.holdings.usdc = vault.holdings.usdc * k;
  out.depositUsd = vault.depositUsd * k;
  out.feesUsd = vault.feesUsd * k;
  out.valueUsd = valueAt(out, price);
  return out;
}

/** The vault's value at `price`: its SOL (in the LP, idle and staked) at that price plus its USDC. */
export function valueAt(vault: Pick<VaultState, "holdings">, price: number): number {
  const h = vault.holdings;
  return (h.lpSol + h.idleSol + h.jitoSolInSol) * price + h.usdc;
}
