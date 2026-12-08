import type { CoinGeckoClient } from "../client.ts";
import { type Candle, getPoolOhlcv } from "../ohlcv.ts";
import { ORCA_SOL_USDC, type PoolRef } from "../pools.ts";
import { barsFromCandles, hourlyVolatility } from "../scoring/flow.ts";
import type { Sourced } from "../sourced.ts";

/**
 * Volatility now against the day's, from the mainnet pool's candles (DES-970). Both windows use the same 1-minute
 * candles: a volatility estimate grows as the candles shrink (on 2026-12-08 the same day measured 1.50%/h on 1-minute
 * candles and 0.77%/h on 15-minute ones), so only like against like says whether the market got jumpier. 1-second
 * candles are for paid plans only (keyless answers 401), and a day of them would take 87 calls.
 */

export interface VolatilityReading {
  timeframe: "minute";
  aggregate: 1;
  /** Hourly volatility over the last hour, ratio (0.0062 = 0.62%/h); null with too few trades to measure. */
  lastHourHourly: number | null;
  /** Hourly volatility over the last 24 hours, ratio; null with too few trades. */
  dayHourly: number | null;
  /** lastHour / day; null when either is missing or the day's is 0. */
  ratio: number | null;
  candlesLastHour: number;
  candlesDay: number;
  /** Unix seconds the windows end at: now. */
  endSec: number | null;
  /** Minutes from the end of the newest candle to now: CoinGecko's indexer lag, or a quiet pool. */
  newestAgeMin: number | null;
  /** The newest candle is older than STALE_MINUTES: no reading, since the last hour would really be an older one. */
  stale: boolean;
}

export const STALE_MINUTES = 10;

/** Fewer candles than this in a window and its volatility is not measured: a quiet hour says too little. */
export const MIN_CANDLES_HOUR = 20;
export const MIN_CANDLES_DAY = 200;

/** The reading from 1-minute candles, windows ending at `endSec` (now); defaults to the end of the newest candle. */
export function volatilityFrom(candles: readonly Candle[], endSec?: number): VolatilityReading {
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  const last = sorted.at(-1);
  const end = endSec ?? (last === undefined ? null : last.t + 60);
  if (end === null) {
    return {
      timeframe: "minute",
      aggregate: 1,
      lastHourHourly: null,
      dayHourly: null,
      ratio: null,
      candlesLastHour: 0,
      candlesDay: 0,
      endSec: null,
      newestAgeMin: null,
      stale: false,
    };
  }
  const day = sorted.filter((c) => c.t >= end - 86_400 && c.t < end);
  const hour = day.filter((c) => c.t >= end - 3_600);
  const vol = (cs: readonly Candle[], min: number) =>
    cs.length < min ? null : hourlyVolatility(barsFromCandles(cs, 60));
  const newestAgeMin = last === undefined ? null : Math.max(0, (end - (last.t + 60)) / 60);
  const stale = newestAgeMin !== null && newestAgeMin > STALE_MINUTES;
  const lastHourHourly = stale ? null : vol(hour, MIN_CANDLES_HOUR);
  const dayHourly = vol(day, MIN_CANDLES_DAY);
  const ratio = lastHourHourly === null || dayHourly === null || dayHourly === 0 ? null : lastHourHourly / dayHourly;
  return {
    timeframe: "minute",
    aggregate: 1,
    lastHourHourly,
    dayHourly,
    ratio,
    candlesLastHour: hour.length,
    candlesDay: day.length,
    endSec: end,
    newestAgeMin,
    stale,
  };
}

/** The last day of 1-minute candles (two calls) and the reading from them. */
export async function getVolatility(
  client: CoinGeckoClient,
  options: { pool?: PoolRef } = {},
): Promise<Sourced<VolatilityReading>> {
  const ohlcv = await getPoolOhlcv(client, {
    pool: options.pool ?? ORCA_SOL_USDC,
    timeframe: "minute",
    aggregate: 1,
    days: 1,
  });
  // Windows end now, not at the newest candle: a lagging indexer must not pass off an older hour as the last one.
  return { ...ohlcv, data: volatilityFrom(ohlcv.data.candles, Math.floor(client.now() / 1000)) };
}
