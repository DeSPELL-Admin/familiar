"use client";

import { type PointerEvent, type ReactNode, useMemo, useRef, useState } from "react";
import { pct } from "../lib/format.ts";
import type { PoolOption } from "../lib/pools.ts";
import { priceFromShown, priceUnit, shownEdges, shownPrice } from "../lib/price-unit.ts";
import {
  MIN_HALF_WIDTH,
  type PriceRange,
  priceHistogram,
  RANGE_PRESETS,
  type RangeMode,
  rangeAround,
  rangeStats,
  relativeHalfWidth,
  roundTo,
  widthAllowed,
} from "../lib/range.ts";
import { Icon } from "./icons.tsx";
import { PairIcon } from "./tokens.tsx";

const W = 720;
const H = 120;
const BINS = 72;

const MODES: [RangeMode, string][] = [
  ["wide", RANGE_PRESETS.wide.label],
  ["balanced", RANGE_PRESETS.balanced.label],
  ["narrow", RANGE_PRESETS.narrow.label],
  ["custom", "Custom"],
];

export interface RangeCardProps {
  pool: PoolOption;
  /** Last 7 days of prices; null while loading. */
  prices: number[] | null;
  range: PriceRange;
  mode: RangeMode;
  locked: boolean;
  /** True while prices come from the sample source instead of the replayer. */
  sample: boolean;
  /** `from`: the whole range dragged sideways, its width meant to stay as it was; the range the drag started from. */
  onChange(range: PriceRange, mode: RangeMode, from?: PriceRange): void;
  onUse(): void;
  /** The same card in the vault ("Adjust the range"): its title, a badge after it, and the vault's range now (dashed). */
  title?: string;
  badge?: ReactNode;
  now?: PriceRange;
  /** Under the numbers: the tier's limits and what the vault answers. */
  children?: ReactNode;
  /** In place of "Use this range" (null: no row at all). */
  actions?: ReactNode;
}

/** Range card: 7-day time-at-price bars with the range on top, presets, min/max boxes and what each choice means. */
export function RangeCard({
  pool,
  prices,
  range,
  mode,
  locked,
  sample,
  onChange,
  onUse,
  title = "Set price range",
  badge,
  now,
  children,
  actions,
}: RangeCardProps) {
  const { price, priceDecimals: dp } = pool;
  // Same width the chat reports: around the range's own centre (a preset reports its exact width).
  const halfWidth = relativeHalfWidth(range, price, mode);
  // The chart shows at least ±12% around the price and always both edges, with some room past them.
  const pad = (range.hi - range.lo) * 0.25;
  const min = Math.max(0, Math.min(price * 0.88, range.lo - pad, now ? now.lo - pad : Number.POSITIVE_INFINITY));
  const max = Math.max(price * 1.12, range.hi + pad, now ? now.hi + pad : 0);
  const centre = (min + max) / 2;
  const span = (max - min) / 2 / centre;
  const x = (p: number) => Math.max(0, Math.min(W, ((p - min) / (max - min)) * W));
  // ⇄ flips the shown unit: the chart runs the other way (higher token0-per-token1 to the right) and the boxes swap.
  const [flipped, setFlipped] = useState(false);
  const xv = (p: number) => (flipped ? W - x(p) : x(p));
  const priceAt = (px: number) => min + (px / W) * (max - min);

  const bins = useMemo(() => (prices ? priceHistogram(prices, centre, span, BINS) : []), [prices, centre, span]);
  const peak = Math.max(0.0001, ...bins.map((b) => b.share));
  const stats = prices ? rangeStats(prices, price, range, dp) : null;
  const unit = priceUnit(pool.token0, pool.token1, flipped);
  const minGap = price * MIN_HALF_WIDTH * 2;

  const setEdges = (lo: number, hi: number, from?: PriceRange) => {
    const r = { lo: roundTo(Math.max(0, lo), dp), hi: roundTo(hi, dp) };
    if (!widthAllowed(r)) return;
    onChange(r, "custom", from);
  };

  const pickMode = (m: RangeMode) => {
    if (m === "custom") return onChange(range, "custom");
    onChange(rangeAround(price, RANGE_PRESETS[m].halfWidth, dp), m);
  };

  // Drag: grab an edge to move it, or inside the range to move both.
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ zone: "lo" | "hi" | "move"; startX: number; start: PriceRange } | null>(null);
  const [dragging, setDragging] = useState(false);
  const toChartX = (e: PointerEvent) => {
    const r = svgRef.current?.getBoundingClientRect();
    const shown = r ? ((e.clientX - r.left) / r.width) * W : 0;
    // Back to the chart's own direction, where the drag math works in the pool's unit.
    return flipped ? W - shown : shown;
  };
  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    if (locked) return;
    const cx = toChartX(e);
    const a = x(range.lo);
    const b = x(range.hi);
    const zone = Math.abs(cx - a) < 12 ? "lo" : Math.abs(cx - b) < 12 ? "hi" : cx > a && cx < b ? "move" : null;
    if (!zone) return;
    drag.current = { zone, startX: cx, start: range };
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const dp_ = priceAt(toChartX(e)) - priceAt(d.startX);
    if (d.zone === "lo") setEdges(Math.min(d.start.lo + dp_, d.start.hi - minGap), d.start.hi);
    else if (d.zone === "hi") setEdges(d.start.lo, Math.max(d.start.hi + dp_, d.start.lo + minGap));
    else setEdges(d.start.lo + dp_, d.start.hi + dp_, d.start);
  };
  const onUp = () => {
    drag.current = null;
    setDragging(false);
  };

  const step = Math.max(10 ** -dp, roundTo(price * 0.005, dp));
  const edges = shownEdges(range, flipped);
  const ticks = [0, 18, 36, 54, 71].map((i) => min + ((i + 0.5) / BINS) * (max - min));

  return (
    <div className={`card cardpad rng${locked ? " locked" : ""}`} data-card="range">
      <div className="hd">
        <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={22} />
        <b style={{ fontSize: 14, whiteSpace: "nowrap" }}>{title}</b>
        {badge}
        <span className="num" style={{ marginLeft: "auto", color: "var(--muted)", fontSize: 12, whiteSpace: "nowrap" }}>
          Current <b style={{ color: "var(--text)" }}>{shownPrice(price, flipped, dp === 0 ? 1 : dp)}</b>
        </span>
        <button
          type="button"
          className="invbtn"
          aria-label={`Prices in ${unit}. Show in ${priceUnit(pool.token0, pool.token1, !flipped)}`}
          onClick={() => setFlipped((f) => !f)}
        >
          {unit}
          <span aria-hidden>⇄</span>
        </button>
      </div>
      <div className="seg dim-when-locked" role="radiogroup" aria-label="Range width">
        {MODES.map(([m, label]) => (
          // biome-ignore lint/a11y/useSemanticElements: segmented control styled as buttons
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            className={mode === m ? "on" : ""}
            disabled={locked}
            onClick={() => pickMode(m)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className={`hist${locked ? "" : " ed"}`}>
        <svg
          ref={svgRef}
          width="100%"
          viewBox={`0 0 ${W} ${H + 22}`}
          style={{ display: "block", overflow: "visible", cursor: dragging ? "grabbing" : undefined }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          role="img"
          aria-label={`Time spent at each price over the last 7 days, with the range ${shownPrice(edges[0].value, flipped, dp)} to ${shownPrice(edges[1].value, flipped, dp)} ${unit}`}
        >
          {now && (
            <g data-now>
              <rect
                x={Math.min(xv(now.lo), xv(now.hi))}
                width={Math.abs(xv(now.hi) - xv(now.lo))}
                y={0}
                height={H}
                fill="rgba(255,255,255,.025)"
                stroke="var(--muted)"
                strokeOpacity={0.5}
                strokeDasharray="4 4"
              />
              <text x={Math.min(xv(now.lo), xv(now.hi)) + 6} y={13} fill="var(--muted)" fontSize={11}>
                Now
              </text>
            </g>
          )}
          <rect
            x={Math.min(xv(range.lo), xv(range.hi))}
            width={Math.abs(xv(range.hi) - xv(range.lo))}
            y={0}
            height={H}
            fill="rgba(255,138,61,.07)"
          />
          {bins.map((b, i) => {
            const mid = (b.from + b.to) / 2;
            const on = mid >= range.lo && mid < range.hi;
            const h = Math.max(2, Math.round((b.share / peak) * (H - 18)));
            return (
              <rect
                // biome-ignore lint/suspicious/noArrayIndexKey: bins are positional
                key={i}
                x={(((flipped ? BINS - 1 - i : i) * W) / BINS + 1).toFixed(1)}
                y={H - h}
                width={(W / BINS - 2).toFixed(1)}
                height={h}
                rx={2}
                fill={on ? "var(--ember)" : "var(--line2)"}
                opacity={on ? 0.9 : 1}
              />
            );
          })}
          {(
            [
              ["lo", range.lo],
              ["hi", range.hi],
            ] as const
          ).map(([edge, v]) => (
            <g key={edge} data-edge={edge} data-x={Math.round(xv(v))}>
              <line x1={xv(v)} x2={xv(v)} y1={0} y2={H} stroke="var(--ember)" strokeWidth={2} />
              {!locked && (
                <>
                  <rect x={xv(v) - 4} y={H / 2 - 16} width={8} height={32} rx={3} fill="var(--ember)" />
                  <line x1={xv(v) - 1.5} x2={xv(v) - 1.5} y1={H / 2 - 7} y2={H / 2 + 7} stroke="var(--ember-ink)" />
                  <line x1={xv(v) + 1.5} x2={xv(v) + 1.5} y1={H / 2 - 7} y2={H / 2 + 7} stroke="var(--ember-ink)" />
                </>
              )}
            </g>
          ))}
          <line x1={xv(price)} x2={xv(price)} y1={-4} y2={H} stroke="var(--text)" strokeDasharray="3 3" />
          <line x1={0} x2={W} y1={H} y2={H} stroke="var(--line)" />
          {ticks.map((t) => (
            <text key={t} x={xv(t)} y={H + 16} fill="var(--dim)" fontSize={11} textAnchor="middle">
              {shownPrice(t, flipped, dp)}
            </text>
          ))}
        </svg>
      </div>
      <div className="mm">
        {(["Min price", "Max price"] as const).map((label, i) => {
          const box = edges[i] ?? edges[0];
          const set = (v: number) => (box.edge === "lo" ? setEdges(v, range.hi) : setEdges(range.lo, v));
          return (
            <PriceBox
              key={label}
              label={label}
              text={shownPrice(box.value, flipped, dp)}
              unit={unit}
              locked={locked}
              onSet={(typed) => set(priceFromShown(typed, flipped))}
              onNudge={(d) => set(box.value + d * box.dir * step)}
            />
          );
        })}
      </div>
      <div className="nums">
        <div className="stat">
          <div className="l">Time in range · 7d</div>
          <div className="n" data-testid="time-in-range">
            {stats ? pct(stats.timeInRange) : "—"}
          </div>
        </div>
        <div className="stat">
          <div className="l">Width</div>
          <div className="n" data-testid="range-width">
            ±{(halfWidth * 100).toFixed(1)}%
          </div>
        </div>
        <div className="stat">
          <div className="l">Fees vs Wide</div>
          <div className="n" style={{ color: "var(--mint)" }} data-testid="fee-multiplier">
            {stats ? `×${stats.feeMultiplier.toFixed(1)}` : "—"}
          </div>
        </div>
      </div>
      {children}
      {actions !== undefined ? (
        actions
      ) : (
        <div className="hide-when-locked" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {sample && <span className="note">Sample 7-day prices until the price replayer is connected</span>}
          <button type="button" className="btn primary sm" style={{ marginLeft: "auto" }} onClick={onUse}>
            Use this range
          </button>
        </div>
      )}
    </div>
  );
}

function PriceBox({
  label,
  text,
  unit,
  locked,
  onSet,
  onNudge,
}: {
  label: string;
  /** The price as shown (in the card's current unit). */
  text: string;
  unit: string;
  locked: boolean;
  onSet(v: number): void;
  onNudge(direction: 1 | -1): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft.replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) onSet(n);
    setDraft(null);
  };
  return (
    <div className="pricebox">
      <small>{label}</small>
      <input
        aria-label={label}
        inputMode="decimal"
        readOnly={locked}
        value={draft ?? text}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
      {!locked && (
        <span className="steps dim-when-locked">
          <button type="button" aria-label={`Raise ${label}`} onClick={() => onNudge(1)}>
            <Icon.plus />
          </button>
          <button type="button" aria-label={`Lower ${label}`} onClick={() => onNudge(-1)}>
            <Icon.minus />
          </button>
        </span>
      )}
      <span className="unit">{unit}</span>
    </div>
  );
}
