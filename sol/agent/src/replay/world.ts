/**
 * The replayed market (DES-985; any scoring pool since DES-991): the snapshot's candles on an even grid of their length (15 minutes or an hour), the
 * JitoSOL ratio at any time, and the scoring context the council's tools would have loaded at a meeting time t. The context only holds data from
 * before t (candles that closed by t, ratio points up to t): the tools never see the future.
 */
import {
  barsFromCandles,
  COIN_IDS,
  DEFAULT_HORIZON_HOURS,
  DEVNET_POOL,
  type FlowBar,
  type LstRatio,
  MOVE_NETWORK_FEE_SOL,
  marketStats,
  type PoolOhlcv,
  type PoolRef,
  poolDecimals,
  readLstRatio,
  type ScoringContext,
  type Sourced,
  type WhirlpoolState,
} from "@familiar/sol-data";
import { poolOfSnapshot, type ReplaySnapshot } from "./snapshot.ts";

/** Days of candles and ratio points the tools look back over, as the live agent's scoring context does. */
export const LOOKBACK_DAYS = 30;

export interface FeeTier {
  id: string;
  /** Fee rate the position earns on the pool's volume, and pays on its own swaps. */
  rate: number;
  label: string;
}

export class ReplayWorld {
  readonly snapshot: ReplaySnapshot;
  /** The mainnet pool the candles are from (SOL/USDC, or JUP/USDC for DES-991): its coin, tokens and decimals. */
  readonly pool: PoolRef;
  /** Every bar (`barSec` long) from the first candle to the last, oldest first; a missing candle is a flat bar, no volume. */
  readonly bars: FlowBar[];
  /** Candle length, seconds. */
  readonly barSec: number;
  readonly #ratio: { t: number; ratio: number }[];
  readonly #lookbackBars: number;
  readonly #stats = new Map<number, ReturnType<typeof marketStats>>();
  readonly #lst = new Map<number, LstRatio>();

  constructor(snapshot: ReplaySnapshot, options: { lookbackDays?: number } = {}) {
    this.snapshot = snapshot;
    this.pool = poolOfSnapshot(snapshot);
    if (!this.baseIsSol && !(snapshot.solPriceUsd !== undefined && snapshot.solPriceUsd > 0)) {
      throw new Error(`${this.pool.name}: the snapshot has no SOL price for the network fees`);
    }
    this.barSec = snapshot.barSec;
    this.bars = evenBars(snapshot);
    this.#ratio = [...snapshot.lstRatio].sort((a, b) => a.t - b.t);
    this.#lookbackBars = Math.round(((options.lookbackDays ?? LOOKBACK_DAYS) * 86_400) / this.barSec);
  }

  /** Whether the pool's base token is SOL: only then is there a stake pool (JitoSOL) for its idle base. */
  get baseIsSol(): boolean {
    return this.pool.base.coinId === COIN_IDS.sol;
  }

  /** SOL in USD at t, for network fees: the replayed price on a SOL pool, the snapshot's fixed SOL price on another. */
  solPriceAt(t: number): number {
    return this.baseIsSol ? this.priceAt(t) : (this.snapshot.solPriceUsd as number);
  }

  /** Index of the bar that starts at `t`. */
  indexAt(t: number): number {
    const first = this.bars[0] as FlowBar;
    return Math.round((t - first.t) / this.barSec);
  }

  /** The price at time t: the close of the bar that ended at t. */
  priceAt(t: number): number {
    const i = this.indexAt(t) - 1;
    const bar = this.bars[Math.max(0, Math.min(i, this.bars.length - 1))] as FlowBar;
    return bar.close;
  }

  /** The last ratio point at or before t (the first point before the data starts). */
  ratioAt(t: number): number {
    const points = this.#ratio;
    let lo = 0;
    let hi = points.length - 1;
    if (t < (points[0] as { t: number }).t) return (points[0] as { ratio: number }).ratio;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((points[mid] as { t: number }).t <= t) lo = mid;
      else hi = mid - 1;
    }
    return (points[lo] as { ratio: number }).ratio;
  }

  /** The first time a meeting can see a full lookback: the end of the lookback window. */
  get firstMeetingSec(): number {
    const first = this.bars[0] as FlowBar;
    return first.t + this.#lookbackBars * this.barSec;
  }

  get endSec(): number {
    const last = this.bars.at(-1) as FlowBar;
    return last.t + last.seconds;
  }

  /** The bars a meeting at t sees: the lookback window of bars that closed by t. */
  barsBefore(t: number): FlowBar[] {
    const end = this.indexAt(t);
    return this.bars.slice(Math.max(0, end - this.#lookbackBars), end);
  }

  /** The scoring context the council's tools load at a meeting at t, for one fee tier. */
  contextAt(t: number, tier: FeeTier): ScoringContext {
    const bars = this.barsBefore(t);
    if (bars.length < 8) throw new RangeError(`too few bars before ${iso(t)}`);
    let stats = this.#stats.get(t);
    if (!stats) {
      stats = marketStats(bars);
      this.#stats.set(t, stats);
    }
    const price = this.priceAt(t);
    const at = iso(t);
    const envelope = <T>(tool: Sourced<T>["tool"], data: T): Sourced<T> => ({
      source: "mainnet-data",
      provider: "coingecko",
      tool,
      plan: "keyless",
      fetchedAt: at,
      cached: false,
      data,
    });
    const pool = this.pool;
    const solPrice = this.solPriceAt(t);
    const ohlcv: PoolOhlcv = {
      pool,
      timeframe: this.barSec === 3_600 ? "hour" : "minute",
      aggregate: this.barSec === 3_600 ? 1 : 15,
      currency: "token",
      candles: [],
      coverage: { requestedFrom: iso(bars[0]?.t ?? t), requestedTo: at, from: null, to: null, complete: true },
    };
    const whirlpool: WhirlpoolState = {
      address: this.snapshot.pool.address,
      slot: 0,
      readAt: this.snapshot.fetchedAt,
      tickSpacing: this.snapshot.pool.tickSpacing,
      feeRate: this.snapshot.pool.feeRate,
      liquidityRaw: "0",
      liquidity: this.snapshot.activeLiquidity,
      price,
      tickCurrent: 0,
      mintA: pool.base.mint,
      mintB: pool.quote.mint,
    };
    return {
      pool,
      market: { bars, stats, reference: price },
      ohlcv: envelope("coingecko.pool_ohlcv", ohlcv),
      reference: envelope("coingecko.simple_price", {
        coinId: pool.base.coinId,
        vsCurrency: "usd",
        price,
        priceAt: at,
      }),
      lst: envelope("coingecko.market_chart", this.lstAt(t)),
      whirlpool,
      solPriceUsd: solPrice,
      params: {
        feeRate: tier.rate,
        ourFeeRate: tier.rate,
        tickSpacing: DEVNET_POOL.tickSpacing,
        activeLiquidity: this.snapshot.activeLiquidity,
        networkCostUsd: MOVE_NETWORK_FEE_SOL * solPrice,
        horizonHours: DEFAULT_HORIZON_HOURS,
        decimals: poolDecimals(pool),
        pair: `${pool.base.symbol}/${pool.quote.symbol}`,
      },
    };
  }

  /** sol/data's JitoSOL yield over the lookback's ratio points up to t (its own log-fit, getLstRatio's reader). */
  lstAt(t: number): LstRatio {
    let lst = this.#lst.get(t);
    if (!lst) {
      const from = t - this.#lookbackBars * this.barSec;
      const prices = this.#ratio.filter((p) => p.t >= from && p.t <= t).map((p) => [p.t * 1000, p.ratio]);
      lst = readLstRatio({ prices }, COIN_IDS.jitoSol);
      this.#lst.set(t, lst);
    }
    return lst;
  }
}

/** The candles on an even grid. A missing candle (no trade) is a flat bar at the previous close with no volume. */
function evenBars(snapshot: ReplaySnapshot): FlowBar[] {
  const step = snapshot.barSec;
  const candles = [...snapshot.candles].sort((a, b) => a.t - b.t);
  const byT = new Map(candles.map((c) => [c.t, c]));
  const first = candles[0];
  const last = candles.at(-1);
  if (!first || !last) throw new RangeError("no candles");
  const out: FlowBar[] = [];
  let prev = first.close;
  for (let t = first.t; t <= last.t; t += step) {
    const c = byT.get(t);
    if (c) {
      const [bar] = barsFromCandles([c], step);
      out.push(bar as FlowBar);
      prev = c.close;
    } else {
      out.push({ t, seconds: step, low: prev, high: prev, close: prev, volumeUsd: 0 });
    }
  }
  return out;
}

export function iso(sec: number): string {
  return new Date(sec * 1000).toISOString();
}
