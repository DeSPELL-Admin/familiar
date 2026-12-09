/**
 * Our devnet pieces (sol/devnet, DES-962/968), read only: the SOL/USDC Whirlpool's price for the demo vault, and the
 * test JitoSOL stake pool's ratio (the StakePool port). Nothing here sends a transaction.
 *
 * Until the vault program client lands (DES-961), the vault is the in-memory demo vault. With real data it takes the
 * devnet pool's price on every read, so the pool price the council checks against CoinGecko is a real one (the pool's
 * bot keeps it near CoinGecko's). Its holdings stay the demo's, scaled once to that price.
 */
import {
  COIN_IDS,
  DEVNET_TEST_JITOSOL_MINT,
  getWhirlpoolState,
  type PoolRef,
  type RpcFetch,
  SOLANA_NETWORK,
} from "@familiar/sol-data";
import { createStakePoolReader, readDeployment, resolveCluster } from "@familiar/sol-devnet";
import type { StakePool, VaultState } from "./ports.ts";

/** The devnet pool from sol/devnet's record, as sol/data's Whirlpool reader takes it; null before setup ran. */
export function devnetPoolRef(): PoolRef | null {
  const d = readDeployment("devnet");
  if (!d) return null;
  return {
    network: SOLANA_NETWORK,
    address: d.pool,
    dex: "orca",
    name: "SOL / USDC (devnet)",
    base: { symbol: "SOL", mint: d.solMint, decimals: 9, coinId: COIN_IDS.sol },
    quote: { symbol: "USDC", mint: d.usdcMint, decimals: 6 },
    feeRate: d.feeRate / 1_000_000,
    tickSpacing: d.tickSpacing,
  };
}

/** The mints our devnet pool and stake pool use (wSOL, test USDC, test JitoSOL): what the token check reads. */
export function devnetMints(pool: PoolRef): VaultState["mints"] {
  return { sol: pool.base.mint, usdc: pool.quote.mint, jitoSol: DEVNET_TEST_JITOSOL_MINT };
}

export interface PoolPrice {
  price: number;
  readAt: string;
}

/** Reads the pool's price (USDC per SOL) from its Whirlpool account on every call. */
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
