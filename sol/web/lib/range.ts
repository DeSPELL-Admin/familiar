/**
 * Price-range math for the range card. Every number the card shows comes from these functions;
 * the agents only interpret them.
 *
 * Prices are "token1 per token0" (USDC per SOL, USDC per JUP).
 */

export type RangeMode = "wide" | "balanced" | "narrow" | "custom";

/** Half-widths of the preset ranges (plan: Wide ±10% · Balanced ±5% (default) · Narrow ±3% · Custom). */
export const RANGE_PRESETS = {
  wide: { label: "Wide ±10%", halfWidth: 0.1 },
  balanced: { label: "Balanced ±5%", halfWidth: 0.05 },
  narrow: { label: "Narrow ±3%", halfWidth: 0.03 },
} as const satisfies Record<Exclude<RangeMode, "custom">, { label: string; halfWidth: number }>;

export const DEFAULT_RANGE_MODE: RangeMode = "balanced";

/** Narrowest and widest half-width the card accepts (a ±0.5% range would need moving every few minutes). */
export const MIN_HALF_WIDTH = 0.005;
export const MAX_HALF_WIDTH = 0.5;

export interface PriceRange {
  lo: number;
  hi: number;
}

export function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

export function clampHalfWidth(halfWidth: number): number {
  return Math.min(MAX_HALF_WIDTH, Math.max(MIN_HALF_WIDTH, halfWidth));
}

/** A range of ±halfWidth around `center`, rounded to the pool's price decimals. */
export function rangeAround(center: number, halfWidth: number, decimals: number): PriceRange {
  const w = clampHalfWidth(halfWidth);
  return { lo: roundTo(center * (1 - w), decimals), hi: roundTo(center * (1 + w), decimals) };
}

/** Half-width of a range as a fraction of the current price (the card's "Width ±x%"). */
export function halfWidthOf(range: PriceRange, price: number): number {
  return (range.hi - range.lo) / 2 / price;
}

/** The preset whose half-width matches the range around `price`, or "custom". */
export function modeOf(range: PriceRange, price: number, decimals: number): RangeMode {
  for (const [mode, preset] of Object.entries(RANGE_PRESETS) as [
    Exclude<RangeMode, "custom">,
    { halfWidth: number },
  ][]) {
    const r = rangeAround(price, preset.halfWidth, decimals);
    if (r.lo === range.lo && r.hi === range.hi) return mode;
  }
  return "custom";
}

/** Share of the price samples that fall inside [lo, hi). 0..1. */
export function timeInRange(prices: readonly number[], range: PriceRange): number {
  if (prices.length === 0) return 0;
  let inside = 0;
  for (const p of prices) if (p >= range.lo && p < range.hi) inside++;
  return inside / prices.length;
}

export interface HistogramBin {
  /** Lower price edge of the bin. */
  from: number;
  /** Upper price edge of the bin. */
  to: number;
  /** Share of all samples in this bin. 0..1. */
  share: number;
}

/**
 * Time spent at each price over the history, as `bins` equal-width bins over [center·(1−span), center·(1+span)].
 * Samples outside the window are counted in the edge bins so the bars still add up to 100%.
 */
export function priceHistogram(prices: readonly number[], center: number, span: number, bins: number): HistogramBin[] {
  const min = center * (1 - span);
  const step = (2 * center * span) / bins;
  const counts = new Array<number>(bins).fill(0);
  for (const p of prices) {
    const i = Math.min(bins - 1, Math.max(0, Math.floor((p - min) / step)));
    counts[i] = (counts[i] ?? 0) + 1;
  }
  const total = prices.length || 1;
  return counts.map((c, i) => ({ from: min + i * step, to: min + (i + 1) * step, share: c / total }));
}

export interface PriceBar {
  from: number;
  to: number;
  /** Bar height in chart units: the tallest bar is `tallest`, an empty slice still 2 so the row reads. */
  height: number;
}

/**
 * The range chart's time-at-price bars: `bins` equal slices of [min, max], each as high as its share of `prices`
 * against the busiest slice. No prices or an empty window gives no bars.
 */
export function priceBars(
  prices: readonly number[],
  min: number,
  max: number,
  bins: number,
  tallest: number,
): PriceBar[] {
  if (prices.length === 0 || !(max > min) || bins < 1) return [];
  const centre = (min + max) / 2;
  const histogram = priceHistogram(prices, centre, (max - min) / 2 / centre, bins);
  const peak = Math.max(0.0001, ...histogram.map((b) => b.share));
  return histogram.map((b) => ({
    from: b.from,
    to: b.to,
    height: Math.max(2, Math.round((b.share / peak) * tallest)),
  }));
}

/**
 * The range chart's price window: at least ±12% around the price, and every range shown with a quarter of the drawn
 * range's width as room past its edges (and past the other range's, when there is one).
 */
export function chartWindow(price: number, range: PriceRange, other?: PriceRange): { min: number; max: number } {
  const pad = (range.hi - range.lo) * 0.25;
  return {
    min: Math.max(0, Math.min(price * 0.88, range.lo - pad, other ? other.lo - pad : Number.POSITIVE_INFINITY)),
    max: Math.max(price * 1.12, range.hi + pad, other ? other.hi + pad : 0),
  };
}

/**
 * Token amounts for one unit of concentrated liquidity (Orca Whirlpool, same math as Uniswap v3) at `price` in [lo, hi].
 * x = token0, y = token1. Outside the range the position is all one token.
 */
export function amountsPerLiquidity(price: number, range: PriceRange): { x: number; y: number } {
  const sa = Math.sqrt(range.lo);
  const sb = Math.sqrt(range.hi);
  const sp = Math.min(sb, Math.max(sa, Math.sqrt(price)));
  return { x: (sb - sp) / (sp * sb), y: sp - sa };
}

/** Liquidity bought by one unit of value (in token1) — how concentrated the range is. */
export function liquidityPerValue(price: number, range: PriceRange): number {
  const { x, y } = amountsPerLiquidity(price, range);
  return 1 / (x * price + y);
}

/**
 * Expected fees of `range` relative to the Wide preset, for the same deposit over the same history:
 * (liquidity per dollar × time in range) ÷ the same for Wide. Ignores rebalancing costs.
 */
export function feeMultiplierVsWide(
  prices: readonly number[],
  price: number,
  range: PriceRange,
  decimals: number,
): number {
  const wide = rangeAround(price, RANGE_PRESETS.wide.halfWidth, decimals);
  const base = liquidityPerValue(price, wide) * timeInRange(prices, wide);
  if (base === 0) return 0;
  return (liquidityPerValue(price, range) * timeInRange(prices, range)) / base;
}

export interface RangeStats {
  /** 0..1 */
  timeInRange: number;
  halfWidth: number;
  feeMultiplier: number;
}

export function rangeStats(prices: readonly number[], price: number, range: PriceRange, decimals: number): RangeStats {
  return {
    timeInRange: timeInRange(prices, range),
    halfWidth: halfWidthOf(range, price),
    feeMultiplier: feeMultiplierVsWide(prices, price, range, decimals),
  };
}

/** Where a range sits for "narrower"/"wider": a preset is centred on the price, a custom range on its own middle. */
export function rangeCentre(range: PriceRange, price: number, mode: RangeMode): number {
  return mode === "custom" ? (range.lo + range.hi) / 2 : price;
}

/** Half-width relative to the range's centre; a preset reports its exact width (its edges are rounded). */
export function relativeHalfWidth(range: PriceRange, price: number, mode: RangeMode): number {
  if (mode !== "custom") return RANGE_PRESETS[mode].halfWidth;
  const centre = rangeCentre(range, price, mode);
  return centre > 0 ? (range.hi - range.lo) / 2 / centre : 0;
}

/**
 * Whether a typed or dragged range has a width the chat would also accept: between ±0.5% and ±50% around its own
 * centre (a little slack for edges rounded to the pool's decimals).
 */
export function widthAllowed(range: PriceRange): boolean {
  if (!(range.lo >= 0 && range.hi > range.lo)) return false;
  const half = (range.hi - range.lo) / (range.hi + range.lo);
  return half >= MIN_HALF_WIDTH - 1e-4 && half <= MAX_HALF_WIDTH + 1e-4;
}
