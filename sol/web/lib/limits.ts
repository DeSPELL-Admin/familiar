import type { ProgramErrorName } from "./api-types.ts";
import { amountsPerLiquidity, type PriceRange, roundTo } from "./range.ts";

/**
 * What a range move costs against the LP tier, the way the vault program checks it (sol/program, DES-961):
 * - the swap that re-balances the two tokens into the new range, as a share of the vault (OverTierLimit), and
 * - how far an edge moves, in widths of the range now (the tier's shift).
 * A narrower range is the owner's call whatever its size (WidthNeedsOwner).
 */

/** Share of the position's value held in token0 at `price` in `range`. */
export function token0Share(price: number, range: PriceRange): number {
  const { x, y } = amountsPerLiquidity(price, range);
  return (x * price) / (x * price + y);
}

export interface TierLimits {
  /** Share of the vault the LP tier lets one move swap alone (Tier 1 = 0.10). */
  maxShare: number;
  /** Edge shift the tier allows alone, in widths of the range now (Tier 1 = 1×). */
  maxShift: number;
}

export interface MoveCheck {
  /** Swap needed to move the whole position into `next` (USD). */
  size: number;
  sizeMax: number;
  /** Largest edge move, in widths of the old range. */
  shift: number;
  shiftMax: number;
  moved: boolean;
  /** The new range is narrower than the one the owner set. */
  narrower: boolean;
  /** Inside the tier on size and shift (width aside). */
  withinTier: boolean;
  /** The agent key may send it alone: inside the tier and not narrower. */
  alone: boolean;
  /** What the program would answer if the agent sent it alone. */
  errors: ProgramErrorName[];
}

const EPS = 1e-9;

export function checkMove(
  price: number,
  valueUsd: number,
  old: PriceRange,
  next: PriceRange,
  limits: TierLimits,
): MoveCheck {
  const size = valueUsd * Math.abs(token0Share(price, next) - token0Share(price, old));
  const sizeMax = valueUsd * limits.maxShare;
  const width = old.hi - old.lo;
  const shift = Math.max(Math.abs(next.lo - old.lo), Math.abs(next.hi - old.hi)) / width;
  const moved = Math.abs(next.lo - old.lo) > EPS || Math.abs(next.hi - old.hi) > EPS;
  const narrower = next.hi - next.lo < width - EPS;
  const overSize = size > sizeMax + EPS;
  const overShift = shift > limits.maxShift + EPS;
  const errors: ProgramErrorName[] = [];
  if (overSize || overShift) errors.push("OverTierLimit");
  if (narrower) errors.push("WidthNeedsOwner");
  const withinTier = !overSize && !overShift;
  return {
    size,
    sizeMax,
    shift,
    shiftMax: limits.maxShift,
    moved,
    narrower,
    withinTier,
    alone: withinTier && !narrower,
    errors,
  };
}

/**
 * The largest move from `old` toward `target` that the tier allows alone: same direction, edges moved by the same
 * fraction, rounded to the pool's price decimals.
 */
export function fitMove(
  price: number,
  valueUsd: number,
  old: PriceRange,
  target: PriceRange,
  limits: TierLimits,
  decimals: number,
): PriceRange {
  const at = (t: number): PriceRange => ({
    lo: roundTo(old.lo + (target.lo - old.lo) * t, decimals),
    hi: roundTo(old.hi + (target.hi - old.hi) * t, decimals),
  });
  const ok = (r: PriceRange) => checkMove(price, valueUsd, old, r, limits).withinTier;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const t = (lo + hi) / 2;
    if (ok(at(t))) lo = t;
    else hi = t;
  }
  // Rounding can push the last step just over; back off a little until it fits.
  for (let k = 1; k >= 0.5; k -= 0.01) {
    const r = at(lo * k);
    if (ok(r)) return r;
  }
  return old;
}

/**
 * "Shrink to fit" on the sign card: back to the width the owner set (keeping the proposal's centre), then the largest
 * move toward it the tier allows. The result goes through alone.
 */
export function shrinkToFit(
  price: number,
  valueUsd: number,
  old: PriceRange,
  proposal: PriceRange,
  limits: TierLimits,
  decimals: number,
): PriceRange {
  const half = (old.hi - old.lo) / 2;
  const centre = (proposal.lo + proposal.hi) / 2;
  const sameWidth = { lo: roundTo(centre - half, decimals), hi: roundTo(centre + half, decimals) };
  return fitMove(price, valueUsd, old, sameWidth, limits, decimals);
}

/** The LP tier's limits: share of the vault per move and edge shift (SPEC: Tier 0/1/2/3). */
export const LP_LIMITS: readonly TierLimits[] = [
  { maxShare: 0, maxShift: 0 },
  { maxShare: 0.1, maxShift: 1 },
  { maxShare: 0.25, maxShift: 2 },
  { maxShare: 0.5, maxShift: 4 },
];

const NOTHING_ALONE: TierLimits = { maxShare: 0, maxShift: 0 };

/** An LP tier's limits; an unknown tier allows nothing alone. */
export function lpLimits(tier: number): TierLimits {
  return LP_LIMITS[tier] ?? NOTHING_ALONE;
}
