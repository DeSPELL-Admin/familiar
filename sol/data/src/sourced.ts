import type { CoinGeckoPlan } from "./config.ts";

/**
 * Every value this package returns says where it came from and when we fetched it (DES-963). The web app shows the
 * source as the "Mainnet data" tag and the time as the "CoinGecko ref · 12s ago" chip.
 */

/** Numbers computed from CoinGecko mainnet data; the screen's lilac "Mainnet data" tag. */
export const MAINNET_DATA = "mainnet-data" as const;
export type MainnetData = typeof MAINNET_DATA;

/** CoinGecko's attribution line, shown at the bottom or right edge of every screen that uses this data. */
export const COINGECKO_ATTRIBUTION = "Data provided by CoinGecko";

/** The tool tags the meeting records cite (sol-kit.js tool chips). */
export const COINGECKO_TOOLS = [
  "coingecko.pool_trades",
  "coingecko.pool_ohlcv",
  "coingecko.derivatives",
  "coingecko.token_info",
  "coingecko.simple_price",
  "coingecko.market_chart",
] as const;
export type CoinGeckoTool = (typeof COINGECKO_TOOLS)[number];

/**
 * The computed tools: scores (DES-964), the token safety check (DES-969) and the outside signals (DES-970), worked out from the CoinGecko data above
 * (and, for safety, the mint accounts read on chain), never fetched themselves.
 */
export const SCORING_TOOLS = [
  "move_economics",
  "rebalance_economics",
  "lst_economics",
  "markout",
  "token_safety",
  "outside_signals",
] as const;
export type ScoringTool = (typeof SCORING_TOOLS)[number];

export interface Sourced<T> {
  source: MainnetData;
  provider: "coingecko";
  tool: CoinGeckoTool | ScoringTool;
  plan: CoinGeckoPlan;
  /**
   * ISO time of the HTTP response this value came from. A cached value keeps its first fetch time. A score carries the
   * oldest fetch time among its inputs.
   */
  fetchedAt: string;
  /** True when this call was answered from the cache without a request. */
  cached: boolean;
  data: T;
}

/** Seconds from `at` (ISO) to `nowMs`, never negative; null when `at` does not parse. */
export function ageSec(at: string, nowMs: number = Date.now()): number | null {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / 1000));
}

/** "12s", "3m", "2h", "4d": the short age the chips use. */
export function formatAge(sec: number): string {
  if (sec < 60) return `${Math.floor(sec)}s`;
  if (sec < 3_600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86_400) return `${Math.floor(sec / 3_600)}h`;
  return `${Math.floor(sec / 86_400)}d`;
}

/**
 * How old a CoinGecko reference price may be before the chip turns to "stale". CoinGecko refreshes simple prices
 * every 20-60 s depending on the plan, so two minutes means a missed refresh, not a slow one.
 */
export const REFERENCE_STALE_AFTER_SEC = 120;

export interface ReferenceChip {
  stale: boolean;
  ageSec: number | null;
  /** "CoinGecko ref · 12s ago", or "CoinGecko stale · 3m" past the limit or when the time is unknown. */
  label: string;
}

/** The reference-price chip for a price whose time is `at` (the price's own update time when CoinGecko gives one). */
export function referenceChip(
  at: string,
  nowMs: number = Date.now(),
  staleAfterSec: number = REFERENCE_STALE_AFTER_SEC,
): ReferenceChip {
  const age = ageSec(at, nowMs);
  if (age === null) return { stale: true, ageSec: null, label: "CoinGecko stale · time unknown" };
  if (age > staleAfterSec) return { stale: true, ageSec: age, label: `CoinGecko stale · ${formatAge(age)}` };
  return { stale: false, ageSec: age, label: `CoinGecko ref · ${formatAge(age)} ago` };
}
