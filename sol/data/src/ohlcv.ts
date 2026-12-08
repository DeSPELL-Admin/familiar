import type { CoinGeckoClient } from "./client.ts";
import { CoinGeckoShapeError } from "./client.ts";
import { arr, isoFromSec, num, obj, segment, solanaAddress } from "./parse.ts";
import { ORCA_SOL_USDC, type PoolRef } from "./pools.ts";
import type { Sourced } from "./sourced.ts";
import type { Coverage } from "./trades.ts";

/**
 * Mainnet pool candles (coingecko.pool_ohlcv): GET /networks/{network}/pools/{pool}/ohlcv/{timeframe}.
 * Up to 1000 candles a call, newest first; we page back with before_timestamp = oldest - 1 (the documented way to
 * avoid repeating a candle) and return them oldest first. Keyless and Demo reach back 6 months; Analyst to 2021.
 * This is how the 30-day backtest works without an Analyst key: 15-minute candles for 30 days are 3 calls.
 */

export type Timeframe = "day" | "hour" | "minute" | "second";

/** Allowed `aggregate` values per timeframe (docs: Pool OHLCV Chart by Pool Address). */
export const OHLCV_AGGREGATES: Readonly<Record<Timeframe, readonly number[]>> = {
  day: [1],
  hour: [1, 4, 12],
  minute: [1, 5, 15],
  second: [1, 15, 30],
};

const TIMEFRAME_SEC: Readonly<Record<Timeframe, number>> = { day: 86_400, hour: 3_600, minute: 60, second: 1 };

export interface Candle {
  /** Unix seconds at the start of the candle. */
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Traded volume in USD. */
  volumeUsd: number;
}

export interface PoolOhlcv {
  pool: PoolRef;
  timeframe: Timeframe;
  aggregate: number;
  /** "usd" prices are USD per base token; "token" prices are quote per base (USDC per SOL). */
  currency: "usd" | "token";
  /** Oldest first, no repeats. */
  candles: Candle[];
  coverage: Coverage;
}

export interface PoolOhlcvOptions {
  pool?: PoolRef;
  timeframe?: Timeframe;
  aggregate?: number;
  /** Window ending at `beforeSec` (or now). Pages back until it is covered. Default: one page. */
  days?: number;
  /** Candles in one page, at most 1000. Default 1000. */
  limit?: number;
  /** Unix seconds; return candles up to and including the one holding this time. Default now. */
  beforeSec?: number;
  currency?: "usd" | "token";
  /** Fill intervals with no swaps (OHLC = previous close, volume 0). */
  includeEmpty?: boolean;
  /** Most pages to read. Default 50. */
  maxPages?: number;
}

const OHLCV_TTL_MS = 60_000;

export async function getPoolOhlcv(
  client: CoinGeckoClient,
  options: PoolOhlcvOptions = {},
): Promise<Sourced<PoolOhlcv>> {
  const pool = options.pool ?? ORCA_SOL_USDC;
  const timeframe = options.timeframe ?? "minute";
  const aggregate = options.aggregate ?? (timeframe === "minute" ? 15 : 1);
  if (!OHLCV_AGGREGATES[timeframe].includes(aggregate)) {
    throw new RangeError(`aggregate ${aggregate} is not allowed for ${timeframe}`);
  }
  const limit = Math.min(options.limit ?? 1000, 1000);
  const currency = options.currency ?? "usd";
  const maxPages = options.maxPages ?? 50;
  const endSec = options.beforeSec ?? Math.floor(client.now() / 1000);
  const startSec = options.days === undefined ? null : endSec - Math.round(options.days * 86_400);
  const path = `/networks/${segment(pool.network)}/pools/${solanaAddress(pool.address, "pool")}/ohlcv/${timeframe}`;

  const byTime = new Map<number, Candle>();
  let before = options.beforeSec;
  let first: { fetchedAt: string; cached: boolean } | undefined;
  let reachedStart = false;
  let ranOut = false;
  for (let i = 0; i < maxPages; i += 1) {
    const fetched = await client.get(
      "onchain",
      path,
      {
        aggregate,
        before_timestamp: before,
        limit,
        currency,
        // Our base token by mint: the API's own "base" is USDC on some Orca SOL/USDC pools.
        token: pool.base.mint,
        include_empty_intervals: options.includeEmpty === true ? true : undefined,
      },
      OHLCV_TTL_MS,
    );
    first ??= fetched;
    const page = readOhlcv(fetched.body);
    for (const c of page) byTime.set(c.t, c);
    const oldest = page.reduce((min, c) => Math.min(min, c.t), Number.POSITIVE_INFINITY);
    if (page.length < limit) ranOut = true;
    if (startSec === null) break;
    if (oldest <= startSec) {
      reachedStart = true;
      break;
    }
    if (ranOut || !Number.isFinite(oldest)) break;
    before = oldest - 1;
  }

  const step = TIMEFRAME_SEC[timeframe] * aggregate;
  const candles = [...byTime.values()]
    .filter((c) => startSec === null || c.t + step > startSec)
    .sort((a, b) => a.t - b.t);
  const requestedFrom = isoFromSec(startSec ?? candles[0]?.t ?? endSec);
  const coverage: Coverage = {
    requestedFrom,
    requestedTo: isoFromSec(endSec),
    from: candles[0] === undefined ? null : isoFromSec(candles[0].t),
    to: candles.at(-1) === undefined ? null : isoFromSec((candles.at(-1) as Candle).t),
    complete: startSec === null || reachedStart || ranOut,
  };
  if (!coverage.complete) coverage.note = `Stopped after ${maxPages} pages of ${limit} candles.`;
  else if (ranOut && !reachedStart && startSec !== null) {
    coverage.note = "The API has no older candles for this pool on this plan.";
  }
  return client.sourced(
    "coingecko.pool_ohlcv",
    first ?? { fetchedAt: new Date(client.now()).toISOString(), cached: false },
    {
      pool,
      timeframe,
      aggregate,
      currency,
      candles,
      coverage,
    },
  );
}

export function readOhlcv(body: unknown): Candle[] {
  const root = obj(body, "ohlcv");
  const data = obj(root.data, "ohlcv.data");
  const attributes = obj(data.attributes, "ohlcv.data.attributes");
  const list = arr(attributes.ohlcv_list, "ohlcv.ohlcv_list");
  return list.map((row, i) => {
    const r = arr(row, `ohlcv_list[${i}]`);
    if (r.length < 6) throw new CoinGeckoShapeError(`ohlcv_list[${i}]: expected 6 values`);
    return {
      t: num(r[0], `ohlcv_list[${i}][0]`),
      open: num(r[1], `ohlcv_list[${i}][1]`),
      high: num(r[2], `ohlcv_list[${i}][2]`),
      low: num(r[3], `ohlcv_list[${i}][3]`),
      close: num(r[4], `ohlcv_list[${i}][4]`),
      volumeUsd: num(r[5], `ohlcv_list[${i}][5]`),
    };
  });
}
