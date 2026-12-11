/**
 * The LST depeg check (DES-1068). CoinGecko's JitoSOL/SOL ratio is two USD prices divided, so one hourly point wobbles
 * by more than a percent: on 2026-12-11 7VF8's meetings read −1.39% under the pool, then +1.31%, then −0.07%. One point
 * turned the check on and off from one meeting to the next. The check reads the median of the last 6 hours instead,
 * and goes on at 0.5% under the pool ratio but off only under 0.25%. Between the two it keeps what it was; that state
 * is not stored, but replayed over the last day's points, so a restart reads the same answer.
 */

export interface RatioPoint {
  /** Unix seconds. */
  t: number;
  /** SOL per JitoSOL. */
  ratio: number;
}

/** Hours of points the median takes. */
export const DEPEG_WINDOW_HOURS = 6;
/** The median this far under the pool ratio turns the check on: no new staking, the owner decides about unstaking. */
export const DEPEG_ON = 0.005;
/** Once on, it stays on until the median is back under this gap. */
export const DEPEG_OFF = 0.0025;
/** Hours of points the check replays to know whether it was on: what the providers keep. */
export const DEPEG_LOOKBACK_HOURS = 24;

const HOUR = 3600;

/** The last DEPEG_LOOKBACK_HOURS of points, oldest first: what the LST numbers carry for the check. */
export function recentRatios(points: readonly RatioPoint[]): RatioPoint[] {
  const sorted = points.filter((p) => p.ratio > 0).sort((a, b) => a.t - b.t);
  const last = sorted.at(-1);
  if (!last) return [];
  return sorted.filter((p) => p.t > last.t - DEPEG_LOOKBACK_HOURS * HOUR);
}

export interface DepegReading {
  /** (pool − median market) / pool: positive when JitoSOL trades under its pool ratio. */
  gap: number;
  /** The median of the market ratio over the window ending at the last point. */
  median: number;
  /** How many points the median took. */
  points: number;
  /** Whether the check is on: no new staking. */
  on: boolean;
}

/** The check against the pool ratio, or null without a pool ratio or any market point. */
export function depegReading(points: readonly RatioPoint[], poolRatio: number | null): DepegReading | null {
  if (poolRatio === null || !(poolRatio > 0)) return null;
  const sorted = recentRatios(points);
  if (sorted.length === 0) return null;
  let on = false;
  let reading: DepegReading | null = null;
  for (let i = 0; i < sorted.length; i++) {
    const end = sorted[i] as RatioPoint;
    const window = sorted.slice(0, i + 1).filter((p) => p.t > end.t - DEPEG_WINDOW_HOURS * HOUR);
    const median = medianOf(window.map((p) => p.ratio));
    const gap = (poolRatio - median) / poolRatio;
    // The day's first points have short windows (one point at the start): they do not turn the check on or off. The
    // last point always counts, so a short history still gets an answer.
    const counts = end.t - (sorted[0] as RatioPoint).t >= (DEPEG_WINDOW_HOURS - 1) * HOUR || i === sorted.length - 1;
    if (counts && !on && gap > DEPEG_ON) on = true;
    else if (counts && on && gap < DEPEG_OFF) on = false;
    reading = { gap, median, points: window.length, on };
  }
  return reading;
}

function medianOf(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
