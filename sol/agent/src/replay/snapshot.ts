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

export const SNAPSHOT_VERSION = 1;
export const BAR_SEC = 15 * 60;

export interface ReplaySnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** ISO time the data was fetched. */
  fetchedAt: string;
  pool: { address: string; feeRate: number; tickSpacing: number };
  /** Oldest first, 15-minute candles, USDC per SOL. */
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
  rpcUrl?: string;
}

export async function fetchSnapshot(client: CoinGeckoClient, options: FetchOptions): Promise<ReplaySnapshot> {
  const pool = ORCA_SOL_USDC;
  const ohlcv = await getPoolOhlcv(client, {
    pool,
    timeframe: "minute",
    aggregate: 15,
    days: options.days,
    maxPages: Math.ceil((options.days * 96) / 1000) + 2,
  });
  if (!ohlcv.data.coverage.complete) {
    throw new Error(`the pool's candles stop short of ${options.days} days: ${ohlcv.data.coverage.note ?? ""}`);
  }
  // CoinGecko serves hourly points for 2 to 90 days.
  const lst = await getLstRatio(client, { coinId: COIN_IDS.jitoSol, days: options.days });
  const whirlpool = await getWhirlpoolState({
    pool,
    now: client.now,
    ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
  });
  return {
    version: SNAPSHOT_VERSION,
    fetchedAt: new Date(client.now()).toISOString(),
    pool: { address: pool.address, feeRate: whirlpool.feeRate, tickSpacing: whirlpool.tickSpacing },
    candles: ohlcv.data.candles,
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
  if (parsed.version !== SNAPSHOT_VERSION)
    throw new Error(`${path}: snapshot version ${parsed.version} is not ${SNAPSHOT_VERSION}`);
  if (!Array.isArray(parsed.candles) || parsed.candles.length === 0) throw new Error(`${path}: no candles`);
  if (!Array.isArray(parsed.lstRatio) || parsed.lstRatio.length < 2) throw new Error(`${path}: no JitoSOL ratio`);
  if (!(parsed.activeLiquidity > 0)) throw new Error(`${path}: no active liquidity`);
  return parsed;
}

export async function writeSnapshot(path: string, snapshot: ReplaySnapshot): Promise<void> {
  await writeFile(path, `${JSON.stringify(snapshot)}\n`);
}
