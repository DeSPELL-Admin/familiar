/**
 * The mainnet data a replay runs on (DES-985), fetched once and saved, so a rerun from the saved file gives the same
 * numbers without the network:
 *
 *   - 15-minute candles of the mainnet Orca SOL/USDC pool (Czfq…44zE), lookback + replay days. Without a key the
 *     GeckoTerminal API serves the last 180 days; 60 days is 6 pages of 1000 candles.
 *   - CoinGecko's JitoSOL/SOL ratio, hourly over the same days (market_chart, vs SOL).
 *   - The pool's active liquidity, read once from the chain now: there is no history of it, so the replay holds it
 *     fixed (our share of fees is L / (active L + L)).
 *
 * Another pool's data (JUP/USDC, DES-991) is fetched the same way with `pool`, with SOL's USD price at the fetch: the
 * network fees are SOL whatever the pool holds.
 */
import { readFile, writeFile } from "node:fs/promises";
import {
  type Candle,
  COIN_IDS,
  type CoinGeckoClient,
  getLstRatio,
  getPoolOhlcv,
  getSimplePrices,
  getWhirlpoolState,
  ORCA_SOL_USDC,
  type PoolRef,
  type RatioPoint,
  SCORING_POOLS,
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
  /** The candle window asked of CoinGecko (ISO), as its first page was read. Older snapshots have none. */
  requested?: { from: string; to: string };
  /** JitoSOL/SOL market ratio, oldest first. */
  lstRatio: RatioPoint[];
  /** The mainnet pool's active liquidity at `fetchedAt`, in sol/data's human units. */
  activeLiquidity: number;
  /** Where each part came from. */
  sources: { candles: string; lstRatio: string; activeLiquidity: string };
  /** The CoinGecko plan the data was read with. */
  plan: string;
  /**
   * SOL in USD when the data was fetched, for the network fees (paid in SOL) of a pool whose base is not SOL (DES-991).
   * Held fixed over the replay: a move's fee is 0.00002 SOL, a fraction of a cent at any SOL price.
   */
  solPriceUsd?: number;
}

/** The scoring pool a snapshot's candles are from (sol/data SCORING_POOLS), by its address. */
export function poolOfSnapshot(snapshot: Pick<ReplaySnapshot, "pool">): PoolRef {
  const pool = Object.values(SCORING_POOLS).find((p) => p.address === snapshot.pool.address);
  if (!pool) throw new Error(`${snapshot.pool.address}: not a pool the replay knows (sol/data SCORING_POOLS)`);
  return pool;
}

export interface FetchOptions {
  /** Total days of candles and ratios: the tools' lookback plus the replay. */
  days: number;
  /** Candle length, 900 or 3600. Default 900. */
  barSec?: number;
  rpcUrl?: string;
  /** The mainnet pool, one of sol/data SCORING_POOLS (the replay runs any of them). Default ORCA_SOL_USDC. */
  pool?: PoolRef;
  /**
   * How many candles late the first one may start (no trade in the window's first slots: GeckoTerminal leaves an empty
   * slot out). Default 0; the replay and replay-data pass 8 (a late start only moves the first meeting later), and
   * replay-data reports the empty slots (`candleGaps`).
   */
  lateStartBars?: number;
}

export async function fetchSnapshot(client: CoinGeckoClient, options: FetchOptions): Promise<ReplaySnapshot> {
  const pool = options.pool ?? ORCA_SOL_USDC;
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
  if (!ohlcv.data.coverage.complete || !first || first.t > wantFrom + barSec * (1 + (options.lateStartBars ?? 0))) {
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
  let solPriceUsd: number | undefined;
  if (pool.base.coinId !== COIN_IDS.sol) {
    const prices = await getSimplePrices(client, { ids: [COIN_IDS.sol] });
    solPriceUsd = prices.data[COIN_IDS.sol]?.price;
    if (!(solPriceUsd !== undefined && solPriceUsd > 0)) throw new Error("CoinGecko gave no SOL price");
  }
  return {
    version: SNAPSHOT_VERSION,
    fetchedAt: new Date(client.now()).toISOString(),
    barSec,
    pool: { address: pool.address, feeRate: whirlpool.feeRate, tickSpacing: whirlpool.tickSpacing },
    candles: completeCandles(ohlcv.data.candles, barSec, client.now()),
    requested: { from: ohlcv.data.coverage.requestedFrom, to: ohlcv.data.coverage.requestedTo },
    lstRatio: lst.data.points,
    activeLiquidity: whirlpool.liquidity,
    sources: {
      candles: `${ohlcv.tool} (${ohlcv.data.coverage.from} to ${ohlcv.data.coverage.to})`,
      lstRatio: `${lst.tool} ${COIN_IDS.jitoSol} vs SOL, ${lst.data.points.length} points`,
      activeLiquidity: `Whirlpool account ${pool.address} at slot ${whirlpool.slot} (${whirlpool.readAt})`,
    },
    plan: ohlcv.plan,
    ...(solPriceUsd === undefined ? {} : { solPriceUsd }),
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
  // Another pool's network fees are priced at SOL's price, saved with the snapshot since DES-991's replay: name the
  // problem here, before any replay runs, for a file saved without it.
  const known = Object.values(SCORING_POOLS).find((p) => p.address === parsed.pool.address);
  if (
    known &&
    known.base.coinId !== COIN_IDS.sol &&
    !(typeof parsed.solPriceUsd === "number" && parsed.solPriceUsd > 0)
  )
    throw new Error(`${path}: a ${known.name} snapshot without SOL's price for the network fees; fetch it again`);
  parsed.candles = completeCandles(parsed.candles, parsed.barSec, Date.parse(parsed.fetchedAt));
  return parsed;
}

export async function writeSnapshot(path: string, snapshot: ReplaySnapshot): Promise<void> {
  await writeFile(path, `${JSON.stringify(snapshot)}\n`);
}

export interface CandleGaps {
  /** Candle slots in the window, both ends included: from the first candle to the last, or the window given. */
  slots: number;
  present: number;
  /** Slots with no candle: no trade in that time (GeckoTerminal leaves an empty slot out). */
  missing: number;
  missingShare: number;
  /** The longest run of missing slots, and where it starts (ISO). */
  longestGap: { candles: number; from: string | null };
}

/**
 * How many candle slots have no candle (DES-991: a thin pool's empty slots). `window` (seconds, the first and last
 * slot's start) counts quiet stretches before the first candle and after the last too; without it, only between them.
 */
export function candleGaps(
  candles: readonly Candle[],
  barSec: number,
  window?: { fromSec: number; toSec: number },
): CandleGaps {
  const inside = window ? candles.filter((c) => c.t >= window.fromSec && c.t <= window.toSec) : candles;
  const start = window?.fromSec ?? inside[0]?.t;
  const end = window?.toSec ?? inside.at(-1)?.t;
  if (start === undefined || end === undefined || end < start)
    return { slots: 0, present: 0, missing: 0, missingShare: 0, longestGap: { candles: 0, from: null } };
  const slots = Math.floor((end - start) / barSec) + 1;
  const present = new Set(inside.map((c) => c.t)).size;
  let longest = 0;
  let from: string | null = null;
  // Each candle after the one before it; the window's edges stand in as candles just outside it.
  const times = [start - barSec, ...inside.map((c) => c.t), end + barSec];
  for (let i = 1; i < times.length; i += 1) {
    const prev = times[i - 1] as number;
    const gap = Math.round(((times[i] as number) - prev) / barSec) - 1;
    if (gap > longest) {
      longest = gap;
      from = new Date((prev + barSec) * 1000).toISOString();
    }
  }
  const missing = slots - present;
  return { slots, present, missing, missingShare: missing / slots, longestGap: { candles: longest, from } };
}

/** The candles that had closed when the data was read: the newest one may still be forming. */
export function completeCandles(candles: readonly Candle[], barSec: number, readAtMs: number): Candle[] {
  return candles.filter((c) => (c.t + barSec) * 1000 <= readAtMs);
}
