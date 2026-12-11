/**
 * One agent, several pools (DES-991): each vault runs on the pool it was created on, SOL/USDC or JUP/USDC, and every
 * market read follows that pool. A pool's profile says which pair it is (the base token's CoinGecko id for the
 * reference price, the perps and the outside signals; both tokens' decimals for the tick grid), our devnet pool the
 * vaults trade in, and the mainnet pool of the same Whirlpool model the scoring tools replay.
 *
 * The port's field names that say "sol" keep their names and mean the base token (`pairOf(vault).base` names it).
 * Only SOL has a liquid staking token (our JitoSOL stake pool), so the LST job runs on SOL vaults alone (`canStake`).
 */
import type { PoolRef, TokenDecimals } from "@familiar/sol-data";
import type { PreparedTx, ProgramAction, SimulationResult, VaultProgram, VaultState } from "./ports.ts";
import type { Pair } from "./types.ts";

export const SOL_USDC: Pair = {
  id: "sol-usdc",
  base: "SOL",
  quote: "USDC",
  coinId: "solana",
  decimals: { base: 9, quote: 6 },
};

export const JUP_USDC: Pair = {
  id: "jup-usdc",
  base: "JUP",
  quote: "USDC",
  coinId: "jupiter-exchange-solana",
  decimals: { base: 6, quote: 6 },
};

/** The vault's pair; a vault read without one (the demo, a test) is SOL/USDC. */
export function pairOf(vault: { pair?: Pair | undefined }): Pair {
  return vault.pair ?? SOL_USDC;
}

/** Whether the vault's base token can be staked: SOL into our JitoSOL stake pool. No other base has an LST. */
export function canStake(pair: Pair): boolean {
  return pair.coinId === SOL_USDC.coinId;
}

/**
 * The decimals the tick math takes (sol/data `priceToTick(price, d)`): prices are USDC per base token, so the base is
 * read as token A. A pool that holds the base as token B has the same aligned prices (its ticks negated).
 */
export function tickDecimals(pair: Pair): TokenDecimals {
  return { decimalsA: pair.decimals.base, decimalsB: pair.decimals.quote };
}

export interface PoolProfile {
  pair: Pair;
  /** Our devnet pool, the one the vaults trade in. */
  pool: PoolRef;
  /** The mainnet pool the scoring tools read (candles, active liquidity, fee). */
  scoringPool: PoolRef;
}

/** The pair a sol/data pool reference describes, under the pool card's id. */
export function pairFromPool(id: string, pool: PoolRef): Pair {
  return {
    id,
    base: pool.base.symbol,
    quote: pool.quote.symbol,
    coinId: pool.base.coinId,
    decimals: { base: pool.base.decimals, quote: pool.quote.decimals },
  };
}

/** The pools this agent runs vaults on, by our devnet pool's address. */
export class PoolProfiles {
  readonly #byPool = new Map<string, PoolProfile>();

  constructor(profiles: readonly PoolProfile[]) {
    for (const p of profiles) this.#byPool.set(p.pool.address, p);
  }

  get list(): PoolProfile[] {
    return [...this.#byPool.values()];
  }

  /** Our devnet pools' addresses: a vault on any other pool is not run. */
  get pools(): Set<string> {
    return new Set(this.#byPool.keys());
  }

  byPool(address: string): PoolProfile | null {
    return this.#byPool.get(address) ?? null;
  }

  /** The profile for a vault's pool; null for a pool this agent does not run. */
  of(vault: { pool: string }): PoolProfile | null {
    return this.byPool(vault.pool);
  }
}

/**
 * The adapter's `extras` naming each vault by its pool's pair ("JUP/USDC"): without it a vault without SOL is named
 * by its mint ("4Vko…uLCb/USDC") in the vault list, the meeting record and the Memo.
 */
export function pairName(profiles: PoolProfiles): (state: { pool: string }) => { name?: string } {
  return (state) => {
    const pair = profiles.byPool(state.pool)?.pair;
    return pair ? { name: `${pair.base}/${pair.quote}` } : {};
  };
}

/**
 * The vault program with each read's `pair` filled in from its pool's profile. A vault on a pool with no profile keeps
 * what the reader said (the list never admits one: `enrolledVaults`).
 */
export class PairedProgram implements VaultProgram {
  readonly #inner: VaultProgram;
  readonly #profiles: PoolProfiles;
  /** Each vault's pool as last read (a vault's pool never changes). */
  readonly #poolOf = new Map<string, string>();

  constructor(inner: VaultProgram, profiles: PoolProfiles) {
    this.#inner = inner;
    this.#profiles = profiles;
  }

  async read(vault: string, options?: { view?: boolean }): Promise<VaultState> {
    const state = await this.#inner.read(vault, options);
    this.#poolOf.set(vault, state.pool);
    const profile = this.#profiles.of(state);
    return profile ? { ...state, pair: profile.pair } : state;
  }

  /** The vault's pool, once it has been read; null before. */
  poolOf(vault: string): string | null {
    return this.#poolOf.get(vault) ?? null;
  }

  /** The vault's pair, once it has been read; null before or on a pool with no profile. */
  pairOfVault(vault: string): Pair | null {
    const pool = this.#poolOf.get(vault);
    return pool === undefined ? null : (this.#profiles.byPool(pool)?.pair ?? null);
  }

  list(): Promise<string[]> {
    return this.#inner.list();
  }

  prepare(
    vault: string,
    action: ProgramAction,
    signer: "agent" | "owner",
    reference: Parameters<VaultProgram["prepare"]>[3],
  ): Promise<PreparedTx> {
    return this.#inner.prepare(vault, action, signer, reference);
  }

  simulate(tx: PreparedTx): Promise<SimulationResult> {
    return this.#inner.simulate(tx);
  }

  send(tx: PreparedTx): Promise<{ signature: string }> {
    return this.#inner.send(tx);
  }

  confirmOwnerTx(...args: Parameters<VaultProgram["confirmOwnerTx"]>): ReturnType<VaultProgram["confirmOwnerTx"]> {
    return this.#inner.confirmOwnerTx(...args);
  }

  blockTime(signature: string): Promise<string | null> {
    return this.#inner.blockTime(signature);
  }
}
