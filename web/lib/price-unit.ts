import { fmt } from "./format.ts";
import type { PriceRange } from "./range.ts";

/**
 * The range card's price unit (⇄): prices are kept as token1 per token0; flipped, the card shows token0 per token1.
 * Only what is shown flips: the range, the chart's data and what goes on chain stay in the pool's own unit.
 */
export function priceUnit(token0: string, token1: string, flipped: boolean): string {
  return flipped ? `${token0} per ${token1}` : `${token1} per ${token0}`;
}

/** A price in the shown unit: the pool's decimals as before, or four significant digits of the inverse. */
export function shownPrice(price: number, flipped: boolean, decimals: number): string {
  if (!flipped) return fmt(price, decimals);
  if (!(price > 0)) return "∞";
  return Number((1 / price).toPrecision(4)).toString();
}

/** A price typed in the shown unit, back in the pool's unit. */
export function priceFromShown(typed: number, flipped: boolean): number {
  return flipped ? 1 / typed : typed;
}

/**
 * The Min and Max boxes in the shown unit. Flipped, the lowest shown price is the inverse of the range's top, so the
 * Min box edits the `hi` edge and the Max box the `lo` edge; raising a flipped box lowers its edge.
 */
export function shownEdges(
  range: PriceRange,
  flipped: boolean,
): [{ edge: "lo" | "hi"; value: number; dir: 1 | -1 }, { edge: "lo" | "hi"; value: number; dir: 1 | -1 }] {
  return flipped
    ? [
        { edge: "hi", value: range.hi, dir: -1 },
        { edge: "lo", value: range.lo, dir: -1 },
      ]
    : [
        { edge: "lo", value: range.lo, dir: 1 },
        { edge: "hi", value: range.hi, dir: 1 },
      ];
}
