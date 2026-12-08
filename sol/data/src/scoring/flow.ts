import type { Candle } from "../ohlcv.ts";
import { expectedExitHours, geometricTwap } from "./math.ts";

/**
 * The mainnet flow the scores replay (DES-964): bars of price and USD volume from the Orca SOL/USDC pool, oldest first.
 * A bar is a candle: low..high over `seconds`. Trades are not bars: they have no length to weigh time in range by.
 *
 * Without an Analyst key the 30-day history is 15-minute candles (3 calls); 30 days of trades on this pool are
 * millions of trades, so even with a key the 30-day backtest reads candles and trades serve the markout (markout.ts).
 */

export interface FlowBar {
  /** Unix seconds at the start of the bar. */
  t: number;
  /** Bar length in seconds, above 0. */
  seconds: number;
  low: number;
  high: number;
  close: number;
  volumeUsd: number;
}

export function barsFromCandles(candles: readonly Candle[], stepSec: number): FlowBar[] {
  return candles.map((c) => ({
    t: c.t,
    seconds: stepSec,
    low: Math.min(c.low, c.open, c.close),
    high: Math.max(c.high, c.open, c.close),
    close: c.close,
    volumeUsd: c.volumeUsd,
  }));
}

export interface MarketStats {
  /**
   * Hourly volatility of log price. Each log return between closes is divided by the square root of its time gap in
   * hours, so candles CoinGecko leaves out (no trades) do not count a long gap's move as one bar's.
   */
  hourlyVol: number;
  /** Mean USD volume per hour over the bars. */
  volumePerHourUsd: number;
  /** Geometric mean of the closes in the last hour. */
  twap1h: number;
  /** Last close. */
  lastPrice: number;
  /** Hours the bars cover. */
  hours: number;
  bars: number;
}

/** Volatility, volume and the 1h TWAP of candle bars, oldest first. */
export function marketStats(bars: readonly FlowBar[]): MarketStats {
  assertCandles(bars);
  const first = bars[0];
  const last = bars.at(-1);
  if (first === undefined || last === undefined) throw new RangeError("no bars");
  const hours = (last.t + last.seconds - first.t) / 3_600;
  const volume = bars.reduce((s, b) => s + b.volumeUsd, 0);
  const endSec = last.t + last.seconds;
  const lastHour = bars.filter((b) => b.t + b.seconds > endSec - 3_600).map((b) => b.close);
  return {
    hourlyVol: hourlyVolatility(bars),
    volumePerHourUsd: hours > 0 ? volume / hours : 0,
    twap1h: geometricTwap(lastHour),
    lastPrice: last.close,
    hours,
    bars: bars.length,
  };
}

/** Sample standard deviation of log returns per root hour: r / sqrt(gap in hours) between consecutive closes. */
export function hourlyVolatility(bars: readonly FlowBar[]): number {
  const scaled: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1] as FlowBar;
    const cur = bars[i] as FlowBar;
    const gapHours = (cur.t - prev.t) / 3_600;
    if (prev.close > 0 && cur.close > 0 && gapHours > 0)
      scaled.push(Math.log(cur.close / prev.close) / Math.sqrt(gapHours));
  }
  if (scaled.length < 2) return 0;
  const mean = scaled.reduce((s, r) => s + r, 0) / scaled.length;
  return Math.sqrt(scaled.reduce((s, r) => s + (r - mean) ** 2, 0) / (scaled.length - 1));
}

function assertCandles(bars: readonly FlowBar[]): void {
  for (const b of bars) {
    if (!(b.seconds > 0)) throw new RangeError("flow bars must be candles with a length (seconds > 0)");
  }
}

/** Share of a bar inside [lo, hi]: the overlap of its low..high span (spread evenly), or 0/1 for a point. */
export function overlap(bar: FlowBar, lo: number, hi: number): number {
  if (!(bar.high > bar.low)) return bar.close >= lo && bar.close <= hi ? 1 : 0;
  return Math.max(0, Math.min(hi, bar.high) - Math.max(lo, bar.low)) / (bar.high - bar.low);
}

export interface RangeBacktest {
  /** Share of the horizon the price spends inside the range (time-weighted). */
  timeInRange: number;
  /** USD volume traded inside the range over the horizon (all LPs; our share comes later). */
  volumeInRangeUsd: number;
  /** Start points averaged. 0 when the history was too short and the exit-time approximation was used. */
  samples: number;
  method: "rolling-backtest" | "exit-time-approx";
}

export interface BacktestOptions {
  /** Hours between start points. Default 1. */
  everyHours?: number;
  /** Fewer start points than this falls back to the exit-time approximation. Default 24. */
  minSamples?: number;
}

/**
 * Replays a range placed the same way relative to the price at every start point of the history (every hour), over
 * the next `horizonHours`: how long the price stays inside and how much volume trades inside. `lowerRatio` and
 * `upperRatio` are the range edges over today's price, so an off-center range is tested off-center.
 *
 * Inside a candle, price and volume are taken as spread evenly over its low..high span. This keeps the link between
 * volume and price moves (busy hours are often the ones where the price leaves a range), which a time-in-range
 * ratio times average volume would lose.
 */
export function backtestRange(
  bars: readonly FlowBar[],
  lowerRatio: number,
  upperRatio: number,
  horizonHours: number,
  stats: MarketStats,
  options: BacktestOptions = {},
): RangeBacktest {
  const horizonSec = horizonHours * 3_600;
  const everySec = (options.everyHours ?? 1) * 3_600;
  const minSamples = options.minSamples ?? 24;
  assertCandles(bars);
  const endSec = bars.length > 0 ? (bars.at(-1) as FlowBar).t + (bars.at(-1) as FlowBar).seconds : 0;

  let samples = 0;
  let timeSum = 0;
  let volumeSum = 0;
  let nextStart = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < bars.length; i++) {
    const start = bars[i] as FlowBar;
    const from = start.t + start.seconds;
    if (from < nextStart) continue;
    if (from + horizonSec > endSec) break;
    nextStart = from + everySec;
    const lo = start.close * lowerRatio;
    const hi = start.close * upperRatio;
    let inside = 0;
    let covered = 0;
    let volume = 0;
    for (let k = i + 1; k < bars.length; k++) {
      const b = bars[k] as FlowBar;
      if (b.t >= from + horizonSec) break;
      const share = overlap(b, lo, hi);
      inside += share * b.seconds;
      covered += b.seconds;
      volume += share * b.volumeUsd;
    }
    timeSum += covered > 0 ? inside / covered : 0;
    volumeSum += volume;
    samples += 1;
  }
  if (samples >= minSamples) {
    return {
      timeInRange: timeSum / samples,
      volumeInRangeUsd: volumeSum / samples,
      samples,
      method: "rolling-backtest",
    };
  }
  const tau = expectedExitHours(lowerRatio, upperRatio, stats.hourlyVol);
  const timeInRange = Math.min(1, tau / horizonHours);
  return {
    timeInRange,
    volumeInRangeUsd: stats.volumePerHourUsd * horizonHours * timeInRange,
    samples: 0,
    method: "exit-time-approx",
  };
}
