import type { Candle } from "../ohlcv.ts";
import type { PoolTrade } from "../trades.ts";
import { expectedLvr, poolShare } from "./math.ts";

/**
 * Realized LVR as a markout estimate (DES-964): for each mainnet trade, what the LPs lost against the price five
 * minutes later. When a trader buys SOL from the pool at p and the price is p5 five minutes on, the LPs sold that SOL
 * for p and are down base x (p5 - p); a sell is the mirror. The trade's price is taken net of the mainnet pool's fee,
 * so fees do not hide the loss. Summed over the pool's trades it is the pool's realized LVR; our share is the trades
 * inside our range times our share of the active liquidity.
 *
 * It is an estimate: the price five minutes later is the last trade (or one-minute candle close) at or before that
 * time, which sits half a spread off the mid, and active liquidity is held at today's value. Shown next to the
 * expected LVR (formula 4) for the same window and the same liquidity.
 */

export interface MarkoutInput {
  /** Mainnet pool trades, any order. */
  trades: readonly PoolTrade[];
  /** One-minute candles that carry the price past the last trade (optional). */
  candles?: readonly Candle[];
  candleSeconds?: number;
  /** Seconds after each trade the price is marked. Default 300. */
  horizonSec?: number;
  /** The mainnet pool's fee rate (0.0004). */
  sourceFeeRate: number;
  /** The mainnet pool's active liquidity, human units. */
  activeLiquidity: number;
  /** Our liquidity and range; omit for the pool-only figures. */
  ours?: { liquidity: number; lower: number; upper: number };
  /** Hourly volatility for the expected LVR beside it. */
  hourlyVol: number;
}

export interface Markout {
  horizonSec: number;
  /** Trades marked, and trades too recent to mark (no price five minutes on yet). */
  marked: number;
  tooRecent: number;
  /** ISO window of the marked trades. */
  from: string | null;
  to: string | null;
  hours: number;
  /** The whole pool: realized (markout) and expected LVR over the window, USD. */
  pool: { realizedLvrUsd: number; expectedLvrUsd: number; volumeUsd: number };
  /** Our position's share, when `ours` was given. */
  ours: { realizedLvrUsd: number; expectedLvrUsd: number; tradesInRange: number; poolShare: number } | null;
  estimate: true;
  note: string;
}

export const MARKOUT_NOTE =
  "Estimate: LP loss on each mainnet trade against the price five minutes later, net of the pool's fee.";

export function markout(input: MarkoutInput): Markout {
  const horizon = input.horizonSec ?? 300;
  const trades = [...input.trades].sort((a, b) => a.atSec - b.atSec);
  const step = input.candleSeconds ?? 60;
  // The price path: every trade, then candle closes at the candle's end.
  const path = [
    ...trades.map((t) => ({ t: t.atSec, p: t.price })),
    ...(input.candles ?? []).map((c) => ({ t: c.t + step, p: c.close })),
  ].sort((a, b) => a.t - b.t);
  const pathEnd = path.at(-1)?.t ?? Number.NEGATIVE_INFINITY;

  const share = input.ours ? poolShare(input.ours.liquidity, input.activeLiquidity) : 0;
  let marked = 0;
  let tooRecent = 0;
  let poolLoss = 0;
  let ourLoss = 0;
  let inRange = 0;
  let volume = 0;
  let first: number | null = null;
  let last: number | null = null;
  let cursor = 0;
  let lastPrice = Number.NaN;
  for (const trade of trades) {
    const at = trade.atSec + horizon;
    if (at > pathEnd) {
      tooRecent += 1;
      continue;
    }
    // Walk the path forward to the last point at or before `at` (trades are sorted, so `at` only grows).
    while (cursor < path.length && (path[cursor] as { t: number }).t <= at) {
      lastPrice = (path[cursor] as { p: number }).p;
      cursor += 1;
    }
    const p5 = lastPrice;
    const f = input.sourceFeeRate;
    // Buy: the trader's USDC paid the fee, so the pool's price was p (1 - f). Sell: the SOL paid it, so p / (1 - f).
    const base = trade.kind === "buy" ? trade.baseAmount : trade.baseAmount * (1 - f);
    const price = trade.kind === "buy" ? trade.price * (1 - f) : trade.price / (1 - f);
    const loss = trade.kind === "buy" ? base * (p5 - price) : base * (price - p5);
    poolLoss += loss;
    volume += trade.volumeUsd;
    marked += 1;
    first ??= trade.atSec;
    last = trade.atSec;
    if (input.ours && trade.price >= input.ours.lower && trade.price <= input.ours.upper) {
      ourLoss += loss * share;
      inRange += 1;
    }
  }

  const hours = first !== null && last !== null ? (last - first) / 3_600 : 0;
  const lastTrade = trades.at(-1);
  const P = lastTrade?.price ?? 0;
  const ourInRange = marked > 0 ? inRange / marked : 0;
  return {
    horizonSec: horizon,
    marked,
    tooRecent,
    from: first === null ? null : new Date(first * 1000).toISOString(),
    to: last === null ? null : new Date(last * 1000).toISOString(),
    hours,
    pool: {
      realizedLvrUsd: poolLoss,
      expectedLvrUsd: expectedLvr(input.activeLiquidity, P, input.hourlyVol, 1, hours),
      volumeUsd: volume,
    },
    ours: input.ours
      ? {
          realizedLvrUsd: ourLoss,
          expectedLvrUsd: expectedLvr(input.ours.liquidity, P, input.hourlyVol, ourInRange, hours),
          tradesInRange: inRange,
          poolShare: share,
        }
      : null,
    estimate: true,
    note: MARKOUT_NOTE,
  };
}
