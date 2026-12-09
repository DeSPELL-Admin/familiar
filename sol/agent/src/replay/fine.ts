/**
 * LVR on finer candles (DES-989). The replay steps on 15-minute or hourly candles, so its close-to-close LVR misses the
 * swings inside a candle, and its high-low (Parkinson) LVR counts one-trade wicks as if they were the price. This module
 * takes a strategy's position path (its liquidity and range from each time they changed) and measures the close-to-close
 * LVR of the same positions on 1- or 5-minute candles: the same decisions, a finer look at the price.
 *
 * Finer closes also bounce trade to trade (a buy prints above the fair price, the next sell below it): their returns
 * have a negative lag-1 autocorrelation and their realized variance grows as the candles shrink, while on 15-minute and
 * hourly candles it holds still. That bounce is not arbitrage, so the finer LVR is also given noise-corrected: scaled by
 * the realized variance on the replay's candles over the one on the finer candles (LVR goes with the variance).
 *
 * Fetching: GeckoTerminal serves minute candles (aggregate 1 or 5) keyless for the past 180 days, 1,000 per call.
 */

import { readFile, writeFile } from "node:fs/promises";
import {
  type Candle,
  type CoinGeckoClient,
  getPoolOhlcv,
  ORCA_SOL_USDC,
  positionAmounts,
  positionValue,
} from "@familiar/sol-data";
import { type PathPoint, type ReplayResult, START_USD, type StrategyId } from "./run.ts";
import { completeCandles } from "./snapshot.ts";

export const FINE_VERSION = 1;

export interface FineCandles {
  version: number;
  fetchedAt: string;
  /** Candle length, 60 or 300 seconds. */
  barSec: number;
  pool: string;
  candles: Candle[];
  source: string;
}

export async function fetchFine(
  client: CoinGeckoClient,
  options: { barSec: 60 | 300; days: number },
): Promise<FineCandles> {
  const aggregate = options.barSec / 60;
  const ohlcv = await getPoolOhlcv(client, {
    pool: ORCA_SOL_USDC,
    timeframe: "minute",
    aggregate,
    days: options.days,
    maxPages: Math.ceil((options.days * 86_400) / options.barSec / 1000) + 2,
  });
  const first = ohlcv.data.candles[0];
  const wantFrom = Date.parse(ohlcv.data.coverage.requestedFrom) / 1000;
  if (!ohlcv.data.coverage.complete || !first || first.t > wantFrom + options.barSec) {
    throw new Error(
      `${aggregate}-minute candles stop short of ${options.days} days (first ${first ? new Date(first.t * 1000).toISOString() : "none"}): ${ohlcv.data.coverage.note ?? ""}`,
    );
  }
  return {
    version: FINE_VERSION,
    fetchedAt: new Date(client.now()).toISOString(),
    barSec: options.barSec,
    pool: ORCA_SOL_USDC.address,
    candles: completeCandles(ohlcv.data.candles, options.barSec, client.now()),
    source: `${ohlcv.tool} (${ohlcv.data.coverage.from} to ${ohlcv.data.coverage.to})`,
  };
}

export async function readFine(path: string): Promise<FineCandles> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as FineCandles;
  if (parsed.version !== FINE_VERSION) throw new Error(`${path}: fine candles version ${parsed.version}`);
  if (parsed.barSec !== 60 && parsed.barSec !== 300) throw new Error(`${path}: candles of ${parsed.barSec} s`);
  if (!Array.isArray(parsed.candles) || parsed.candles.length === 0) throw new Error(`${path}: no candles`);
  if (!(Date.parse(parsed.fetchedAt) > 0)) throw new Error(`${path}: no fetchedAt`);
  if (parsed.pool !== ORCA_SOL_USDC.address)
    throw new Error(`${path}: candles of pool ${parsed.pool}, not ${ORCA_SOL_USDC.address}`);
  return parsed;
}

export async function writeFine(path: string, fine: FineCandles): Promise<void> {
  await writeFile(path, `${JSON.stringify(fine)}\n`);
}

/** Whether the candles cover [from, to) (Unix seconds), give or take one candle at each end. */
export function covers(fine: FineCandles, from: number, to: number): boolean {
  const first = fine.candles[0];
  const last = fine.candles.at(-1);
  return !!first && !!last && first.t <= from + fine.barSec && last.t + fine.barSec >= to - fine.barSec;
}

/**
 * Close-to-close LVR of the positions in `path` over the candles closing in (from, to]: for each candle, the position
 * in effect when it opened loses x (P' − P) − (V(P') − V(P)) from the previous close P to its close P'. A minute with no
 * trade has no candle; the next candle's move from the last close still counts.
 */
export function lvrOnCandles(
  path: readonly PathPoint[],
  candles: readonly Candle[],
  from: number,
  to: number,
  barSec: number,
): number {
  let lvr = 0;
  let P: number | null = null;
  let k = 0;
  for (const c of candles) {
    if (c.t + barSec <= from) {
      P = c.close;
      continue;
    }
    if (c.t >= to) break;
    if (P === null) P = c.open;
    while (k + 1 < path.length && (path[k + 1]?.t ?? Number.POSITIVE_INFINITY) <= c.t) k += 1;
    const p = path[k];
    const next = c.close;
    if (p && p.t <= c.t && p.L > 0) {
      const x = positionAmounts(p.L, P, p.lower, p.upper).amountA;
      const dV = positionValue(p.L, next, p.lower, p.upper) - positionValue(p.L, P, p.lower, p.upper);
      lvr += x * (next - P) - dV;
    }
    P = next;
  }
  return lvr;
}

export interface FineLvrRow {
  id: StrategyId;
  label: string;
  /** The replay's own LVRs over the span: close-to-close (in the value), high-low, and the conservative larger. */
  close: number;
  highLow: number;
  conservative: number;
  /** Close-to-close LVR of the same positions on the finer candles. */
  fine: number;
  /** `fine` scaled by the variance ratio (FineLvr.noiseFactor): the finer look without the trade-to-trade bounce. */
  corrected: number;
  /** The replay's vs hold and vs the starting $1,000 (close LVR); swap in the finer LVR by subtracting fine − close. */
  vsHold: number;
  vsStart: number;
}

export interface FineLvr {
  span: string;
  replayBarSec: number;
  fineBarSec: number;
  /** Realized variance of log closes over the span, and the lag-1 autocorrelation of the returns, on each candle length. */
  replay: Variance;
  finer: Variance;
  /** replay.variance / finer.variance (at most 1): what `corrected` scales the finer LVR by. */
  noiseFactor: number;
  rows: FineLvrRow[];
  /** The finer LVR (not yet corrected) of each strategy in each of `results`, in order. */
  byResult: { from: string; to: string; fine: Partial<Record<StrategyId, number>> }[];
}

export interface Variance {
  variance: number;
  lag1: number;
  returns: number;
}

/** Realized variance (the sum of squared log returns) of the closes of candles opening in [from, to), and their lag-1 autocorrelation. */
export function realizedVariance(candles: readonly Candle[], from: number, to: number): Variance {
  const closes = candles.filter((c) => c.t >= from && c.t < to).map((c) => c.close);
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log((closes[i] ?? 1) / (closes[i - 1] ?? 1)));
  const mean = r.reduce((a, b) => a + b, 0) / (r.length || 1);
  let num = 0;
  let den = 0;
  for (let i = 0; i < r.length; i++) {
    const d = (r[i] ?? 0) - mean;
    den += d * d;
    if (i > 0) num += d * ((r[i - 1] ?? 0) - mean);
  }
  return { variance: r.reduce((a, b) => a + b * b, 0), lag1: den > 0 ? num / den : 0, returns: r.length };
}

/**
 * The replay's LVRs beside the same positions' LVR on finer candles, summed over `results` (one span, or several
 * windows), at the headline fee tier. Strategies without a position (hold) are left out.
 */
export function fineLvrOf(
  span: string,
  results: readonly ReplayResult[],
  fine: FineCandles,
  replayCandles: readonly Candle[],
): FineLvr {
  const rows = new Map<StrategyId, FineLvrRow>();
  const byResult: FineLvr["byResult"] = [];
  for (const r of results) {
    const each: Partial<Record<StrategyId, number>> = {};
    byResult.push({ from: r.from, to: r.to, fine: each });
    const from = Date.parse(r.from) / 1000;
    const to = Date.parse(r.to) / 1000;
    if (!covers(fine, from, to))
      throw new RangeError(`the ${fine.barSec / 60}-minute candles do not cover ${r.from} to ${r.to}`);
    for (const s of r.tiers[0]?.strategies ?? []) {
      if (s.path.length === 0) continue;
      const row = rows.get(s.id) ?? {
        id: s.id,
        label: s.label,
        close: 0,
        highLow: 0,
        conservative: 0,
        fine: 0,
        corrected: 0,
        vsHold: 0,
        vsStart: 0,
      };
      row.close += s.totals.lvrUsd;
      row.highLow += s.totals.lvrHighLowUsd;
      row.conservative += s.totals.lvrConservativeUsd;
      row.vsHold += s.vsHoldUsd;
      row.vsStart += s.finalUsd - START_USD;
      const lvr = lvrOnCandles(s.path, fine.candles, from, to, fine.barSec);
      row.fine += lvr;
      each[s.id] = lvr;
      rows.set(s.id, row);
    }
  }
  // The windows are back to back: one span from the first start to the last end.
  const from = Math.min(...results.map((r) => Date.parse(r.from) / 1000));
  const to = Math.max(...results.map((r) => Date.parse(r.to) / 1000));
  const replay = realizedVariance(replayCandles, from, to);
  const finer = realizedVariance(fine.candles, from, to);
  const noiseFactor = finer.variance > 0 ? Math.min(1, replay.variance / finer.variance) : 1;
  for (const row of rows.values()) row.corrected = row.fine * noiseFactor;
  return {
    span,
    replayBarSec: results[0]?.barSec ?? 0,
    fineBarSec: fine.barSec,
    replay,
    finer,
    noiseFactor,
    rows: [...rows.values()],
    byResult,
  };
}
