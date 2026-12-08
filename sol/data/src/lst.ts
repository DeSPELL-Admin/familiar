import type { CoinGeckoClient } from "./client.ts";
import { CoinGeckoShapeError } from "./client.ts";
import { arr, num, obj } from "./parse.ts";
import { COIN_IDS } from "./pools.ts";
import type { Sourced } from "./sourced.ts";

/**
 * The JitoSOL/SOL price ratio (coingecko.market_chart): GET /coins/jito-staked-sol/market_chart?vs_currency=sol.
 * JitoSOL grows against SOL as staking rewards accrue, so the ratio's growth over 30 days is the staking yield the
 * LST job weighs against the 0.1% cost of unstaking (lst_economics). For 2-90 days CoinGecko returns hourly points.
 *
 * This is the market ratio (two USD prices divided), not the stake pool's exchange rate, so it wobbles by a few tenths
 * of a percent from hour to hour: on 2026-12-08 the last point was below the first although the trend was up. The
 * yield therefore comes from a least-squares fit of log(ratio) over every point, not from the two end points.
 */

export interface RatioPoint {
  /** Unix seconds. */
  t: number;
  /** SOL per JitoSOL. */
  ratio: number;
}

export interface LstRatio {
  coinId: string;
  /** Oldest first. */
  points: RatioPoint[];
  first: RatioPoint;
  last: RatioPoint;
  /** Days between the first and last point. */
  spanDays: number;
  /** exp(365 × slope of log(ratio) per day) - 1: the staking yield, annualised from the trend of every point. */
  apy: number;
  /** (last / first) ^ (365 / spanDays) - 1: the same from the two end points only; noisy, kept for comparison. */
  endpointApy: number;
}

export interface LstRatioOptions {
  coinId?: string;
  days?: number;
}

/** An hour: the points are hourly, and the yield moves slowly. */
const RATIO_TTL_MS = 3_600_000;

export async function getLstRatio(client: CoinGeckoClient, options: LstRatioOptions = {}): Promise<Sourced<LstRatio>> {
  const coinId = options.coinId ?? COIN_IDS.jitoSol;
  const days = options.days ?? 30;
  const fetched = await client.get(
    "core",
    `/coins/${coinId}/market_chart`,
    { vs_currency: "sol", days, precision: "full" },
    RATIO_TTL_MS,
  );
  return client.sourced("coingecko.market_chart", fetched, readLstRatio(fetched.body, coinId));
}

export function readLstRatio(body: unknown, coinId: string): LstRatio {
  const root = obj(body, "market_chart");
  const points = arr(root.prices, "market_chart.prices")
    .map((row, i) => {
      const r = arr(row, `market_chart.prices[${i}]`);
      return {
        t: Math.floor(num(r[0], `market_chart.prices[${i}][0]`) / 1000),
        ratio: num(r[1], `market_chart.prices[${i}][1]`),
      };
    })
    .filter((p) => p.ratio > 0)
    .sort((a, b) => a.t - b.t);
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined || last.t <= first.t) {
    throw new CoinGeckoShapeError("market_chart: need at least two points to measure the ratio");
  }
  const spanDays = (last.t - first.t) / 86_400;
  const endpointApy = (last.ratio / first.ratio) ** (365 / spanDays) - 1;
  const apy = Math.expm1(logSlopePerDay(points) * 365);
  return { coinId, points, first, last, spanDays, apy, endpointApy };
}

/** Least-squares slope of ln(ratio) against time in days. */
export function logSlopePerDay(points: readonly RatioPoint[]): number {
  const n = points.length;
  let mx = 0;
  let my = 0;
  for (const p of points) {
    mx += p.t / 86_400;
    my += Math.log(p.ratio);
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (const p of points) {
    const dx = p.t / 86_400 - mx;
    sxy += dx * (Math.log(p.ratio) - my);
    sxx += dx * dx;
  }
  return sxx === 0 ? 0 : sxy / sxx;
}
