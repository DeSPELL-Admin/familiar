import type { PricePoint } from "./pool-prices.ts";

/**
 * The picture on a move card: time across, price up. The old range is a band up to the move, the new one a band from
 * it, the pool's price runs through both, a line marks the move, and the price now sits at the right. Pure numbers in
 * SVG units; move-chart.tsx draws them.
 */

/** Hours of price shown before the move and, while that time has passed, after it. */
export const HOURS_BEFORE = 8;
export const HOURS_AFTER = 8;
const HOUR = 3_600_000;
/** A move that just happened still gets a sliver of "after" to draw its new band in. */
const MIN_AFTER_MS = 30 * 60_000;

export const CHART_W = 600;
export const CHART_H = 150;
/** The move's time label and the window's end label need this much width apart (SVG units). */
const MIN_LABEL_GAP = 130;

export interface MoveChartInput {
  /** When the council decided the move, Unix ms. */
  movedAt: number;
  /** The range it left (quote per base), when the meeting logged it. */
  from: [number, number] | null;
  /** The range it moved to. */
  to: [number, number];
  /** The pool price the meeting read. */
  priceAtMove: number | null;
  /** Swap prices around the move, oldest first (empty when the chain has no public log index). */
  path: readonly PricePoint[];
  /** The latest price, wherever it falls in time. */
  now: PricePoint | null;
  nowMs: number;
}

export interface Band {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  lo: number;
  hi: number;
}

export interface MoveChart {
  window: [number, number];
  /** Price edges of the plot. */
  domain: [number, number];
  old: Band | null;
  new: Band;
  /** SVG path of the price as steps (a pool's price stays put between swaps), or null without swaps. */
  line: string | null;
  move: { x: number; y: number | null; price: number | null };
  /** The price now: while the window reaches now it is a dot at the line's end, else a mark on the right edge. */
  now: { x: number; y: number; price: number; inWindow: boolean } | null;
  /** Time labels: the window's start, the move, its end. `flush`: the move's label ends at the move, not around it. */
  times: { x: number; t: number; anchor: "start" | "middle" | "end"; flush?: boolean }[];
}

/** The window around a move: some hours before, and after it as far as now. */
export function moveWindow(movedAt: number, nowMs: number): [number, number] {
  const end = Math.max(Math.min(nowMs, movedAt + HOURS_AFTER * HOUR), movedAt + MIN_AFTER_MS);
  return [movedAt - HOURS_BEFORE * HOUR, end];
}

export function moveChart(input: MoveChartInput): MoveChart {
  const window = moveWindow(input.movedAt, input.nowMs);
  const [start, end] = window;
  const inWin = input.path.filter((p) => p.t >= start && p.t <= end);
  const prices = [
    ...input.to,
    ...(input.from ?? []),
    ...inWin.map((p) => p.price),
    ...(input.priceAtMove ? [input.priceAtMove] : []),
    ...(input.now ? [input.now.price] : []),
  ].filter((p) => Number.isFinite(p) && p > 0);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  const pad = (hi - lo) * 0.08 || hi * 0.01;
  lo -= pad;
  hi += pad;
  const x = (t: number) => ((Math.min(Math.max(t, start), end) - start) / (end - start)) * CHART_W;
  const y = (p: number) => CHART_H - ((p - lo) / (hi - lo)) * CHART_H;
  const band = (r: [number, number], t0: number, t1: number): Band => ({
    x0: x(t0),
    x1: x(t1),
    y0: y(r[1]),
    y1: y(r[0]),
    lo: r[0],
    hi: r[1],
  });
  let line: string | null = null;
  if (inWin.length > 0) {
    const first = inWin[0] as PricePoint;
    const parts = [`M${x(first.t).toFixed(1)},${y(first.price).toFixed(1)}`];
    for (const p of inWin.slice(1)) parts.push(`H${x(p.t).toFixed(1)}V${y(p.price).toFixed(1)}`);
    // The last price holds until the window ends (or now, if that is earlier; never left of the last swap when the
    // viewer's clock runs behind the chain's).
    const last = inWin.at(-1) as PricePoint;
    parts.push(`H${x(Math.max(last.t, Math.min(end, input.nowMs))).toFixed(1)}`);
    line = parts.join("");
  }
  const mx = x(input.movedAt);
  // The latest swap's price is the price now, so it sits at the present: on the plot while the window reaches now,
  // else on the right edge past the window.
  const nowIn = input.nowMs <= end;
  const now = input.now
    ? { x: nowIn ? x(input.nowMs) : CHART_W, y: y(input.now.price), price: input.now.price, inWindow: nowIn }
    : null;
  return {
    window,
    domain: [lo, hi],
    old: input.from ? band(input.from, start, input.movedAt) : null,
    new: band(input.to, input.movedAt, end),
    line,
    move: { x: mx, y: input.priceAtMove ? y(input.priceAtMove) : null, price: input.priceAtMove },
    now,
    // A move this recent leaves no room for the end's label beside the move's, and its own label ends at the move so
    // it stays inside the card.
    times:
      CHART_W - mx >= MIN_LABEL_GAP
        ? [
            { x: 0, t: start, anchor: "start" },
            { x: mx, t: input.movedAt, anchor: "middle" },
            { x: CHART_W, t: end, anchor: "end" },
          ]
        : [
            { x: 0, t: start, anchor: "start" },
            { x: mx, t: input.movedAt, anchor: "middle", flush: true },
          ],
  };
}

/** "08:48" in the viewer's time zone. */
export function clockText(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
