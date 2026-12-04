/**
 * The scorer's arithmetic (DES-828): how a position did over the prices that actually passed, and the comparison of a
 * move against "had we held".
 *
 * Both sides are run through the same model and the same price path, so the comparison is fair even where the model is
 * simple:
 *   - end value      the position's tokens at the last price of the path (concentrated-liquidity math, as in
 *                    agents/math.ts), plus its idle tokens
 *   - fees           every swap whose starting price was inside the range pays volume x fee rate x our share of the
 *                    active liquidity. The active liquidity is the pool's own number from the Swap event; our real
 *                    position is taken out of it while the price is inside the real position's range, so a
 *                    counterfactual position is weighed against everyone else, not against its own twin.
 *   - result         (end value + fees) in USD, against the value the vault started from
 *
 * Prices are human units (token1 per token0); liquidity is in the human units of agents/math.ts. Times are wall-clock
 * milliseconds.
 */
import { positionAmounts, type QuoteToken, usdPerToken1, valuePerLiquidity } from "../agents/math.ts";

/** One swap on the pool. */
export interface PathPoint {
  /** Wall-clock ms of the swap's block. */
  t: number;
  /** Pool price after the swap. */
  price: number;
  /** Swap size in USD (the quote side). */
  volumeUsd: number;
  /** The pool's active liquidity after the swap (human units); null when the source did not have it. */
  liquidity: number | null;
}

/** The prices that passed between two times: the price at `from`, then every swap in (from, to]. */
export interface PricePath {
  from: number;
  to: number;
  startPrice: number;
  /** Time order. */
  points: PathPoint[];
}

/** A position as prices: range edges, liquidity and the idle tokens beside it (human units). */
export interface Position {
  Pa: number;
  Pb: number;
  liquidity: number;
  idle0: number;
  idle1: number;
}

export interface PoolTerms {
  /** Swap fee as a fraction (0.003 = 0.30%). */
  feeRate: number;
  /** Which token is the USD-like quote. */
  quote: QuoteToken;
}

export function inRange(position: Pick<Position, "Pa" | "Pb">, price: number): boolean {
  return price >= position.Pa && price <= position.Pb;
}

/** Value in token1 of the position and its idle tokens at `price`. */
export function valueToken1(position: Position, price: number): number {
  const a = positionAmounts(position.liquidity, price, position.Pa, position.Pb);
  return (a.amount0 + position.idle0) * price + a.amount1 + position.idle1;
}

/** The position all of `value1` (token1) buys in [Pa, Pb] at `price`, nothing idle. */
export function positionFromValue(value1: number, price: number, Pa: number, Pb: number): Position {
  const perL = valuePerLiquidity(price, Pa, Pb);
  return { Pa, Pb, liquidity: perL > 0 && value1 > 0 ? value1 / perL : 0, idle0: 0, idle1: 0 };
}

/** Share of the time in [from, to] the price was inside the range (the price holds between swaps). */
export function inRangeShare(path: PricePath, range: Pick<Position, "Pa" | "Pb">): number {
  const span = path.to - path.from;
  if (!(span > 0)) return inRange(range, path.startPrice) ? 1 : 0;
  let inside = 0;
  let price = path.startPrice;
  let since = path.from;
  for (const p of path.points) {
    const t = Math.min(Math.max(p.t, path.from), path.to);
    if (inRange(range, price)) inside += t - since;
    price = p.price;
    since = t;
  }
  if (inRange(range, price)) inside += path.to - since;
  return Math.min(1, Math.max(0, inside / span));
}

export interface PositionRun {
  /** Position and idle tokens at the path's last price, USD. */
  endValueUsd: number;
  /** Fees the position would have earned (USD at each swap). */
  feesUsd: number;
  totalUsd: number;
  inRangeShare: number;
}

/**
 * Runs a position over the path. `inPool` is the vault's real position during the path (the one the active liquidity
 * already includes), or null when none of ours was in the pool.
 */
export function runPosition(
  position: Position,
  path: PricePath,
  terms: PoolTerms,
  inPool: Pick<Position, "Pa" | "Pb" | "liquidity"> | null,
): PositionRun {
  let fees = 0;
  let before = path.startPrice;
  for (const p of path.points) {
    if (inRange(position, before) && position.liquidity > 0 && p.volumeUsd > 0) {
      const active = p.liquidity ?? 0;
      const ours = inPool && inRange(inPool, before) ? inPool.liquidity : 0;
      const others = Math.max(0, active - ours);
      fees += p.volumeUsd * terms.feeRate * (position.liquidity / (others + position.liquidity));
    }
    before = p.price;
  }
  const end = endPrice(path);
  const endValueUsd = valueToken1(position, end) * usdPerToken1(end, terms.quote);
  return { endValueUsd, feesUsd: fees, totalUsd: endValueUsd + fees, inRangeShare: inRangeShare(path, position) };
}

export function endPrice(path: PricePath): number {
  return path.points.at(-1)?.price ?? path.startPrice;
}

export interface Comparison {
  /** What the vault started from, USD. */
  startUsd: number;
  actual: PositionRun;
  other: PositionRun;
  /** (actual - other) / start: above 0 when the actual side did better. */
  difference: number;
}

/** Two positions over the same path, against the same starting value. */
export function compare(
  actual: Position,
  other: Position,
  startUsd: number,
  path: PricePath,
  terms: PoolTerms,
  inPool: Pick<Position, "Pa" | "Pb" | "liquidity"> | null,
): Comparison {
  const a = runPosition(actual, path, terms, inPool);
  const b = runPosition(other, path, terms, inPool);
  return { startUsd, actual: a, other: b, difference: startUsd > 0 ? (a.totalUsd - b.totalUsd) / startUsd : 0 };
}
