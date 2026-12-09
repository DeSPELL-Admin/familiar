import type { PoolStats, Stamp, VaultView } from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import type { Amounts } from "./deposit.ts";
import { pct } from "./format.ts";

/**
 * The pools a new vault can use and what the setup shows about them.
 *
 * Two kinds of numbers, always labelled apart on screen:
 * - Mainnet data: the mainnet Orca pool read through CoinGecko (volume, TVL, trades, fee APR estimate).
 * - Devnet: our own Orca Whirlpool on Solana devnet, where the vault actually runs (test tokens).
 *
 * The mainnet numbers come from the agent (`GET /pools`, `withStats`); the fixed numbers here are the Solana plan's
 * (SPEC), shown with the Demo tag while the agent has no read for a pool.
 */

export type TokenSymbol = "SOL" | "USDC" | "JUP" | "JitoSOL";

export type PoolId = "sol-usdc" | "jup-usdc";

/** The mainnet Orca pool's last 24 hours, from CoinGecko. */
export interface MainnetPoolStats {
  /** The mainnet pool the numbers come from, shortened, and its own fee tier; null until the plan names one. */
  pool: string | null;
  poolFee: number | null;
  /**
   * An estimate: the fees this position would earn if it sat in the mainnet pool, at that pool's own fee (`poolFee`),
   * yearly (fraction: 0.312 = 31.2%). Not our devnet pool's fee.
   */
  feeAprEstimate: number | null;
  volume24hUsd: number | null;
  tvlUsd: number | null;
  tradesPerDay: number | null;
  /** Who supplied these numbers and when; "demo" until the data API serves them. */
  stamp: Stamp;
}

export interface PoolOption {
  id: PoolId;
  token0: TokenSymbol;
  token1: TokenSymbol;
  /** Fee tier of our devnet Orca pool (fraction): 0.20%, tick spacing 64. The mainnet pool read for data may differ. */
  fee: number;
  /** Devnet pool price, token1 per token0: the design's demo number until it is read from chain (`withPrice`). */
  price: number;
  /** Where `price` came from: the pool's Whirlpool account ("solana"), or the demo. */
  priceStamp?: Stamp;
  priceDecimals: number;
  amountDecimals: number;
  mainnet: MainnetPoolStats;
  /** Our devnet Whirlpool (sol/devnet/deployments/devnet.json); null while no devnet pool is recorded for this pair. */
  devnetPool: string | null;
  /** Devnet test-token balances shown until the wallet's balances are read. */
  sampleBalances: Amounts;
  /** The vault screen this pool opens into (DES-972; the demo vault until the agent API serves the owner's own). */
  vaultPath: string | null;
}

export const POOLS: readonly PoolOption[] = [
  {
    id: "sol-usdc",
    token0: "SOL",
    token1: "USDC",
    fee: 0.002,
    price: 142.38,
    priceDecimals: 2,
    amountDecimals: 4,
    // The main mainnet SOL/USDC pool, Orca 0.04% (Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE), about $79M a day.
    mainnet: {
      pool: "Czfq…44zE",
      poolFee: 0.0004,
      feeAprEstimate: 0.312,
      volume24hUsd: 79_000_000,
      tvlUsd: 21_400_000,
      tradesPerDay: 85_000,
      stamp: DEMO_STAMP,
    },
    devnetPool: "J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y",
    sampleBalances: [6.2, 1200],
    vaultPath: "/vaults/sol-usdc",
  },
  {
    id: "jup-usdc",
    token0: "JUP",
    token1: "USDC",
    fee: 0.002,
    price: 0.8124,
    priceDecimals: 4,
    amountDecimals: 2,
    // The mainnet Orca JUP/USDC 0.04% pool the agent scores with (4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP).
    mainnet: {
      pool: "4Ui9…3szP",
      poolFee: 0.0004,
      feeAprEstimate: 0.227,
      volume24hUsd: 2_900_000,
      tvlUsd: 3_100_000,
      tradesPerDay: 9_400,
      stamp: DEMO_STAMP,
    },
    // Our devnet JUP/USDC Whirlpool with test JUP (sol/devnet/deployments/jup-devnet.json): 0.20%, tick spacing 64.
    devnetPool: "CjfmEj24LQozM5vC1Nc7bZCSXTwLPXQTyuLqwrNLFXGP",
    sampleBalances: [1400, 1200],
    vaultPath: "/vaults/jup-usdc",
  },
];

/** What the fee estimates assume: "Fees as if this position sat in Orca's main SOL/USDC pool (0.04%)". */
export function feeBasis(pool: PoolOption): string {
  const m = pool.mainnet;
  const fee = m.poolFee === null ? "" : ` (${pct(m.poolFee, 2)})`;
  return `Fees as if this position sat in Orca's main ${pool.token0}/${pool.token1} pool${fee}`;
}

/**
 * A vault's pair: the agent's `pair` (DES-991), else the pool's tokens (`pool`), else SOL/USDC. Fields named "sol" in
 * the API (`lpSol`, `idleSol`, `deltaSol`) hold this base token.
 */
export function pairOf(
  view: Pick<VaultView, "pair">,
  pool?: Pick<PoolOption, "token0" | "token1">,
): {
  base: string;
  quote: string;
} {
  if (view.pair) return { base: view.pair.base, quote: view.pair.quote };
  return { base: pool?.token0 ?? "SOL", quote: pool?.token1 ?? "USDC" };
}

/** "J4oN…Qv5Y" */
export function shortKey(key: string): string {
  return key.length > 10 ? `${key.slice(0, 4)}…${key.slice(-4)}` : key;
}

/** Lumen's line on the start screen: which pairs have a devnet pool now. */
export function devnetPoolsLine(pools: readonly PoolOption[] = POOLS): string {
  const name = (p: PoolOption) => `${p.token0} / ${p.token1}`;
  const open = pools.filter((p) => p.devnetPool !== null).map(name);
  const later = pools.filter((p) => p.devnetPool === null).map(name);
  if (open.length === 0) return "Our devnet pools aren’t open yet.";
  const both = (xs: string[]) => xs.join(" and ");
  if (later.length === 0)
    return open.length === 1 ? `${open[0]} is open on devnet.` : `Pools open on devnet: ${both(open)}.`;
  return `${both(open)} ${open.length === 1 ? "is" : "are"} open on devnet; ${both(later)} comes next.`;
}

/**
 * The pool option a vault runs on: by its Whirlpool address, else by the agent's pair id (a pool this build doesn't
 * list), else SOL/USDC.
 */
export function poolForVault(view: Pick<VaultView, "pool" | "pair">): PoolOption {
  return (
    POOLS.find((p) => p.devnetPool === view.pool) ?? POOLS.find((p) => p.id === view.pair?.id) ?? poolById("sol-usdc")
  );
}

export function poolById(id: PoolId): PoolOption {
  const p = POOLS.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown pool ${id}`);
  return p;
}

/** Only a pool holding SOL has idle SOL to stake (the LST job). */
export function hasSol(pool: PoolOption): boolean {
  return pool.token0 === "SOL" || pool.token1 === "SOL";
}

/** The value a new vault starts with in the setup (devnet test tokens). */
export const START_VALUE_USD = 1000;

/** The pool with its price read from chain; the demo pool unchanged while no price was read. */
/**
 * The pools with the agent's mainnet numbers (`GET /pools`) in place of the demo ones. A pool keeps its demo numbers
 * while the agent has no card for it or has not read it yet (`fetchedAt` null, the first seconds after it starts). A
 * failed read keeps the last good numbers with their read time, so the tag tells how old they are.
 */
export function withStats(pools: readonly PoolOption[], stats: readonly PoolStats[] | null): PoolOption[] {
  return pools.map((pool) => {
    const s = stats?.find((x) => x.id === pool.id);
    if (!s || s.fetchedAt === null) return pool;
    return {
      ...pool,
      mainnet: {
        pool: shortKey(s.pool),
        poolFee: s.poolFee,
        feeAprEstimate: s.feeAprEstimate,
        volume24hUsd: s.volume24hUsd,
        tvlUsd: s.tvlUsd,
        tradesPerDay: s.tradesPerDay,
        stamp: { provider: s.provider, fetchedAt: s.fetchedAt },
      },
    };
  });
}

export function withPrice(pool: PoolOption, price: number | null, at: Date = new Date()): PoolOption {
  if (price === null || !(price > 0) || !Number.isFinite(price)) return pool;
  return { ...pool, price, priceStamp: { provider: "solana", fetchedAt: at.toISOString() } };
}
