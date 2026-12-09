/**
 * The mainnet data a replay runs on (DES-985), fetched once and saved, so a rerun from the saved file gives the same
 * numbers without the network:
 *
 *   - 15-minute candles of the mainnet Orca SOL/USDC pool (Czfq…44zE), lookback + replay days. Without a key the
 *     GeckoTerminal API serves the last 180 days; 60 days is 6 pages of 1000 candles.
 *   - CoinGecko's JitoSOL/SOL ratio, hourly over the same days (market_chart, vs SOL).
 *   - The pool's active liquidity, read once from the chain now: there is no history of it, so the replay holds it
 *     fixed (our share of fees is L / (active L + L)).
 */
import { readFile, writeFile } from "node:fs/promises";
import {
  type Candle,
  COIN_IDS,
  type CoinGeckoClient,
  getLstRatio,
  getPoolOhlcv,
  getWhirlpoolState,
  ORCA_SOL_USDC,
  type RatioPoint,
} from "@familiar/sol-data";

export const SNAPSHOT_VERSION = 2;
/** The live agent's candles: 15 minutes. The longer look (several 30-day windows) uses hourly candles. */
export const BAR_SEC = 15 * 60;
export const HOUR_BAR_SEC = 60 * 60;

export interface ReplaySnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** ISO time the data was fetched. */
  fetchedAt: string;
  /** Candle length: 900 (15 minutes) or 3600 (an hour). */
  barSec: number;
  pool: { address: string; feeRate: number; tickSpacing: number };
  /** Oldest first, `barSec` candles, USDC per SOL. */
  candles: Candle[];
  /** JitoSOL/SOL market ratio, oldest first. */
  lstRatio: RatioPoint[];
  /** The mainnet pool's active liquidity at `fetchedAt`, in sol/data's human units. */
  activeLiquidity: number;
  /** Where each part came from. */
  sources: { candles: string; lstRatio: string; activeLiquidity: string };
  /** The CoinGecko plan the data was read with. */
  plan: string;
}

export interface FetchOptions {
  /** Total days of candles and ratios: the tools' lookback plus the replay. */
  days: number;
  /** Candle length, 900 or 3600. Default 900. */
  barSec?: number;
  rpcUrl?: string;
}

export async function fetchSnapshot(client: CoinGeckoClient, options: FetchOptions): Promise<ReplaySnapshot> {
  const pool = ORCA_SOL_USDC;
  const barSec = options.barSec ?? BAR_SEC;
  if (barSec !== BAR_SEC && barSec !== HOUR_BAR_SEC) throw new RangeError(`candles of ${barSec} s are not supported`);
  const ohlcv = await getPoolOhlcv(client, {
    pool,
    ...(barSec === HOUR_BAR_SEC
      ? { timeframe: "hour" as const, aggregate: 1 }
      : { timeframe: "minute" as const, aggregate: 15 }),
    days: options.days,
    maxPages: Math.ceil((options.days * 86_400) / barSec / 1000) + 2,
  });
  const first = ohlcv.data.candles[0];
  const wantFrom = Date.parse(ohlcv.data.coverage.requestedFrom) / 1000;
  // "Complete" also covers an API that has nothing older: check the first candle against the asked start too.
  if (!ohlcv.data.coverage.complete || !first || first.t > wantFrom + barSec) {
    throw new Error(
      `the pool's candles stop short of ${options.days} days (first ${first ? new Date(first.t * 1000).toISOString() : "none"}): ${ohlcv.data.coverage.note ?? ""}`,
    );
  }
  // CoinGecko serves hourly points for 2 to 90 days and daily points beyond: past 90 days the JitoSOL yield lands in
  // daily steps (the same total over a window).
  const lst = await getLstRatio(client, { coinId: COIN_IDS.jitoSol, days: options.days });
  const whirlpool = await getWhirlpoolState({
    pool,
    now: client.now,
    ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
  });
  return {
    version: SNAPSHOT_VERSION,
    fetchedAt: new Date(client.now()).toISOString(),
    barSec,
    pool: { address: pool.address, feeRate: whirlpool.feeRate, tickSpacing: whirlpool.tickSpacing },
    candles: completeCandles(ohlcv.data.candles, barSec, client.now()),
    lstRatio: lst.data.points,
    activeLiquidity: whirlpool.liquidity,
    sources: {
      candles: `${ohlcv.tool} (${ohlcv.data.coverage.from} to ${ohlcv.data.coverage.to})`,
      lstRatio: `${lst.tool} ${COIN_IDS.jitoSol} vs SOL, ${lst.data.points.length} points`,
      activeLiquidity: `Whirlpool account ${pool.address} at slot ${whirlpool.slot} (${whirlpool.readAt})`,
    },
    plan: ohlcv.plan,
  };
}

export async function readSnapshot(path: string): Promise<ReplaySnapshot> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as ReplaySnapshot;
  // Version 1 had 15-minute candles only and no barSec.
  if ((parsed.version as number) === 1 && parsed.barSec === undefined) {
    parsed.version = SNAPSHOT_VERSION;
    parsed.barSec = BAR_SEC;
  }
  if (typeof parsed.fetchedAt !== "string" || !(Date.parse(parsed.fetchedAt) > 0))
    throw new Error(`${path}: no fetchedAt`);
  if (typeof parsed.pool?.address !== "string") throw new Error(`${path}: no pool`);
  if (typeof parsed.sources?.candles !== "string") throw new Error(`${path}: no sources`);
  if (parsed.version !== SNAPSHOT_VERSION)
    throw new Error(`${path}: snapshot version ${parsed.version} is not ${SNAPSHOT_VERSION}`);
  if (parsed.barSec !== BAR_SEC && parsed.barSec !== HOUR_BAR_SEC)
    throw new Error(`${path}: candles of ${parsed.barSec} s`);
  if (!Array.isArray(parsed.candles) || parsed.candles.length === 0) throw new Error(`${path}: no candles`);
  if (!Array.isArray(parsed.lstRatio) || parsed.lstRatio.length < 2) throw new Error(`${path}: no JitoSOL ratio`);
  if (!(parsed.activeLiquidity > 0)) throw new Error(`${path}: no active liquidity`);
  parsed.candles = completeCandles(parsed.candles, parsed.barSec, Date.parse(parsed.fetchedAt));
  return parsed;
}

export async function writeSnapshot(path: string, snapshot: ReplaySnapshot): Promise<void> {
  await writeFile(path, `${JSON.stringify(snapshot)}\n`);
}

/** The candles that had closed when the data was read: the newest one may still be forming. */
export function completeCandles(candles: readonly Candle[], barSec: number, readAtMs: number): Candle[] {
  return candles.filter((c) => (c.t + barSec) * 1000 <= readAtMs);
}
