import type { PriceBar, PriceRange } from "../lib/range.ts";

/** How many slices the range charts cut their window into. */
export const PRICE_BINS = 72;

/**
 * The 7-day time-at-price bars under a range chart (an SVG group), as on the vault's "Set price range" card: slices
 * inside `range` in ember, the rest grey. `flipped` draws them right to left (the chart's unit flipped); `faded` dims
 * the ember for a card whose plan is over.
 */
export function PriceBars({
  bars,
  width,
  height,
  range,
  flipped = false,
  faded = false,
}: {
  bars: readonly PriceBar[];
  width: number;
  height: number;
  range: PriceRange;
  flipped?: boolean;
  faded?: boolean;
}) {
  const n = bars.length;
  return (
    <g data-bars={n}>
      {bars.map((b, i) => {
        const mid = (b.from + b.to) / 2;
        const on = mid >= range.lo && mid < range.hi;
        return (
          <rect
            // biome-ignore lint/suspicious/noArrayIndexKey: bins are positional
            key={i}
            x={(((flipped ? n - 1 - i : i) * width) / n + 1).toFixed(1)}
            y={height - b.height}
            width={(width / n - 2).toFixed(1)}
            height={b.height}
            rx={2}
            fill={on ? "var(--ember)" : "var(--line2)"}
            opacity={on ? (faded ? 0.35 : 0.9) : 1}
          />
        );
      })}
    </g>
  );
}
