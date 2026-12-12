/**
 * The pool card's numbers (`GET /pools`): the mainnet pool whose data drives the scores, with its 24 h volume,
 * liquidity and trade count from CoinGecko's onchain pool endpoint (GeckoTerminal when there is no key). Only data is
 * read from mainnet; nothing is sent there.
 */

import { type CoinGeckoClient, ORCA_JUP_USDC, ORCA_SOL_USDC, type PoolRef } from "@familiar/sol-data";
import type { Clock } from "./ports.ts";
import type { PoolStats } from "./types.ts";

export interface PoolSource {
  pools(): Promise<PoolStats[]>;
  /** Starts a read now if one is due (main calls it once the server is up). */
  refresh?(): Promise<void>;
}

/** The pools the card lists, by the web's pool id: each with the mainnet Orca pool that scores it (DES-991 adds JUP). */
export const CARD_POOLS: readonly { id: string; ref: PoolRef }[] = [
  { id: "sol-usdc", ref: ORCA_SOL_USDC },
  { id: "jup-usdc", ref: ORCA_JUP_USDC },
];

/**
 * Thirty minutes: the card shows a day's totals (24h volume, TVL, trades per day), which half an hour hardly moves, and
 * a Demo key's 10,000 calls a month must last (DES-1072). The card shows no read time, only its source.
 */
export const POOL_STATS_TTL_MS = 1_800_000;

export interface CoinGeckoPoolsOptions {
  pools?: readonly { id: string; ref: PoolRef }[];
  /** Where a failed read is reported; console.warn by default. */
  warn?: (line: string) => void;
}

/**
 * Answers at once with the last good numbers (nulls before the first) and refreshes in the background, at most once in
 * POOL_STATS_TTL_MS whether the read worked or not. A page load never waits on the CoinGecko lane the meetings use,
 * and an outage costs one read per half hour, not one per page load.
 */
export class CoinGeckoPools implements PoolSource {
  readonly #client: CoinGeckoClient;
  readonly #clock: Clock;
  readonly #pools: readonly { id: string; ref: PoolRef }[];
  readonly #warn: (line: string) => void;
  /** The last good reading per pool, kept through a failed read (its fetchedAt says how old it is). */
  readonly #last = new Map<string, PoolStats>();
  #triedAtMs = Number.NEGATIVE_INFINITY;
  #refreshing: Promise<void> | null = null;

  constructor(client: CoinGeckoClient, clock: Clock, options: CoinGeckoPoolsOptions = {}) {
    this.#client = client;
    this.#clock = clock;
    this.#pools = options.pools ?? CARD_POOLS;
    this.#warn = options.warn ?? ((line) => console.warn(line));
  }

  async pools(): Promise<PoolStats[]> {
    void this.refresh();
    return this.#pools.map(({ id, ref }) => this.#last.get(id) ?? poolStatsOf(id, ref, EMPTY, "coingecko", null));
  }

  /** Reads every pool again unless a read started less than POOL_STATS_TTL_MS ago. Never throws. */
  refresh(): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    const now = Date.parse(this.#clock.now());
    if (now - this.#triedAtMs < POOL_STATS_TTL_MS) return Promise.resolve();
    this.#triedAtMs = now;
    this.#refreshing = Promise.all(this.#pools.map((pool) => this.#read(pool))).then(
      () => {
        this.#refreshing = null;
      },
      () => {
        this.#refreshing = null;
      },
    );
    return this.#refreshing;
  }

  async #read({ id, ref }: { id: string; ref: PoolRef }): Promise<void> {
    try {
      if (!BASE58_ADDRESS.test(ref.address)) throw new RangeError(`${ref.address}: not a Solana address`);
      const path = `/networks/${encodeURIComponent(ref.network)}/pools/${ref.address}`;
      // No client cache: this class already reads at most every POOL_STATS_TTL_MS, counted from when a read starts. A
      // cache counted from the response would answer the next due read from memory and push the refresh to ~10 min.
      const fetched = await this.#client.get("onchain", path, {}, 0);
      const numbers = readPool(fetched.body);
      // An answer without the numbers is a failed read: it must not blank out the last good ones as if fresh.
      if (numbers.volume24hUsd === null || numbers.tvlUsd === null || numbers.trades24h === null) {
        throw new Error("the answer has no 24 h volume, liquidity or trade count");
      }
      this.#last.set(id, poolStatsOf(id, ref, numbers, "coingecko", fetched.fetchedAt));
    } catch (error) {
      this.#warn(`[pools] ${id}: could not read (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Demo mode: fixed numbers, marked `demo` so they never read as mainnet data. */
export class DemoPools implements PoolSource {
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async pools(): Promise<PoolStats[]> {
    const now = this.#clock.now();
    return CARD_POOLS.map(({ id, ref }) => poolStatsOf(id, ref, DEMO_NUMBERS[id] ?? EMPTY, "demo", now));
  }
}

interface PoolNumbers {
  volume24hUsd: number | null;
  tvlUsd: number | null;
  trades24h: number | null;
}

const EMPTY: PoolNumbers = { volume24hUsd: null, tvlUsd: null, trades24h: null };

/** Demo numbers near each pool's real size (JUP/USDC: 2026-12-09), so the demo never shows a pool far bigger. */
const DEMO_NUMBERS: Record<string, PoolNumbers> = {
  "sol-usdc": { volume24hUsd: 66_000_000, tvlUsd: 14_000_000, trades24h: 75_000 },
  "jup-usdc": { volume24hUsd: 52_000, tvlUsd: 34_000, trades24h: 8_200 },
};

/** GET /networks/{network}/pools/{address}: volume_usd.h24, reserve_in_usd, transactions.h24 buys + sells. */
export function readPool(body: unknown): PoolNumbers {
  const a = field(field(body, "data"), "attributes");
  const tx = field(field(a, "transactions"), "h24");
  const buys = num(field(tx, "buys"));
  const sells = num(field(tx, "sells"));
  return {
    volume24hUsd: num(field(field(a, "volume_usd"), "h24")),
    tvlUsd: num(field(a, "reserve_in_usd")),
    trades24h: buys !== null && sells !== null ? buys + sells : null,
  };
}

export function poolStatsOf(
  id: string,
  ref: PoolRef,
  n: PoolNumbers,
  provider: PoolStats["provider"],
  fetchedAt: string | null,
): PoolStats {
  const apr =
    n.volume24hUsd !== null && n.tvlUsd !== null && n.tvlUsd > 0
      ? (n.volume24hUsd * ref.feeRate * 365) / n.tvlUsd
      : null;
  return {
    id,
    name: ref.name,
    dex: ref.dex,
    network: ref.network,
    pool: ref.address,
    poolFee: ref.feeRate,
    volume24hUsd: n.volume24hUsd,
    tvlUsd: n.tvlUsd,
    tradesPerDay: n.trades24h,
    feeAprEstimate: apr,
    provider,
    fetchedAt,
  };
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** A finite, non-negative number from a number or a numeric string; null otherwise. */
function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}
