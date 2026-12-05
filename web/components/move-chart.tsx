"use client";

import type { MeetingRecord } from "@familiar/shared";
import { type CSSProperties, useEffect, useState } from "react";
import { decisionRanges } from "../lib/council-log.ts";
import { fmt } from "../lib/format.ts";
import { CHART_H, CHART_W, clockText, HOURS_AFTER, moveChart, moveWindow } from "../lib/move-chart.ts";
import { hasPricePath, type PricePath, poolOfRecord } from "../lib/pool-prices.ts";

/** Same rule as the meeting cards' prices (council-cards priceText), kept here so the two files do not import each other. */
function priceText(n: number): string {
  const abs = Math.abs(n);
  return fmt(n, abs >= 100 ? 0 : abs >= 1 ? 2 : 4);
}

function rangeText([lo, hi]: [number, number]): string {
  return `${priceText(lo)} – ${priceText(hi)}`;
}

/** The pool price the meeting read: its `pool price` fact, else the reference it checked. */
function priceAtMove(record: MeetingRecord): number | null {
  const fact = record.facts.find((f) => f.label === "pool price");
  return fact?.value ?? record.reference?.price?.value ?? null;
}

type Loaded = { status: "loading" } | { status: "path"; path: PricePath } | { status: "numbers" };

/**
 * Where a move went, as a picture: the old range up to the move, the new one after it, the pool's price through both
 * and the price now. The price comes from the pool's swaps on Hedera; elsewhere, or when the log cannot be read, the
 * picture keeps the meeting's own numbers (both ranges and the price it moved at).
 */
export function MoveChart({ record }: { record: MeetingRecord }) {
  const { from, to } = decisionRanges(record);
  const pool = poolOfRecord(record.poolId);
  const movedAt = Date.parse(record.decision.decidedAt);
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });

  useEffect(() => {
    const now = Date.now();
    setNowMs(now);
    if (!pool || !hasPricePath(pool) || !Number.isFinite(movedAt)) {
      setLoaded({ status: "numbers" });
      return;
    }
    const [start, end] = moveWindow(movedAt, now);
    const stop = new AbortController();
    fetch(`/api/pool-prices?pool=${pool}&from=${start}&to=${Math.ceil(end)}`, { signal: stop.signal })
      .then(async (res) => (res.ok ? ((await res.json()) as PricePath) : null))
      .then((path) => setLoaded(path && Array.isArray(path.points) ? { status: "path", path } : { status: "numbers" }))
      .catch(() => {
        if (!stop.signal.aborted) setLoaded({ status: "numbers" });
      });
    return () => stop.abort();
  }, [pool, movedAt]);

  if (!to || nowMs === null || !Number.isFinite(movedAt)) return null;
  const path = loaded.status === "path" ? loaded.path : null;
  const c = moveChart({
    movedAt,
    from,
    to,
    priceAtMove: priceAtMove(record),
    path: path?.points ?? [],
    now: path?.now ?? null,
    // Without a price path the picture is the meeting's numbers alone: the same hours on both sides of the move,
    // whatever the time now.
    nowMs: path ? nowMs : movedAt + HOURS_AFTER * 3_600_000,
  });
  const done = record.outcome === "handed-over";
  const at = (x: number, y: number): CSSProperties => ({
    left: `${(x / CHART_W) * 100}%`,
    top: `${(y / CHART_H) * 100}%`,
  });
  const pct = (x: number) => `${(x / CHART_W) * 100}%`;
  // Moved: the executor took it. Asked: it went to the owner for a signature. Decided: the council chose it but it
  // was not sent.
  const label = done
    ? "Moved"
    : record.outcome === "signature-requested" || record.outcome === "signature-failed"
      ? "Asked"
      : "Decided";
  return (
    <div className="mchart" data-chart="move" data-source={path ? "swaps" : loaded.status}>
      <div
        className="plot"
        role="img"
        aria-label={`Price ${clockText(c.window[0])} to ${clockText(c.window[1])}. ${from ? `Old range ${rangeText(from)}, ` : ""}${done ? "new" : "proposed"} range ${rangeText(to)} from ${clockText(movedAt)}.${c.move.price ? ` Price at the move ${priceText(c.move.price)}.` : ""}${c.now ? ` Now ${priceText(c.now.price)}.` : ""}`}
      >
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden="true">
          {c.old && (
            <rect
              className="old"
              x={c.old.x0}
              y={c.old.y0}
              width={Math.max(0, c.old.x1 - c.old.x0)}
              height={Math.max(1, c.old.y1 - c.old.y0)}
              vectorEffect="non-scaling-stroke"
            />
          )}
          <rect
            className={`new${done ? "" : " proposed"}`}
            x={c.new.x0}
            y={c.new.y0}
            width={Math.max(0, c.new.x1 - c.new.x0)}
            height={Math.max(1, c.new.y1 - c.new.y0)}
            vectorEffect="non-scaling-stroke"
          />
          <line className="mv" x1={c.move.x} x2={c.move.x} y1={0} y2={CHART_H} vectorEffect="non-scaling-stroke" />
          {c.line && <path className="px" d={c.line} vectorEffect="non-scaling-stroke" />}
          {c.now && !c.now.inWindow && (
            <line
              className="nowl"
              x1={CHART_W - 36}
              x2={CHART_W}
              y1={c.now.y}
              y2={c.now.y}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {c.old && (
          <span className="tag old" style={at(c.old.x0, c.old.y0)}>
            Old
          </span>
        )}
        <span className={`tag new${done ? "" : " proposed"}`} style={at(c.new.x1, c.new.y0)}>
          {done ? "New" : "Proposed"}
        </span>
        {c.move.y !== null && <span className="dot mv" style={at(c.move.x, c.move.y)} />}
        {c.now && (
          <>
            <span className="dot now" style={at(c.now.x, c.now.y)} />
            <span className="tag now" style={at(c.now.x, c.now.y)}>
              Now {priceText(c.now.price)}
            </span>
          </>
        )}
      </div>
      <div className="axis num">
        {c.times.map((t) => (
          <span key={t.anchor} className={`${t.anchor}${t.flush ? " flush" : ""}`} style={{ left: pct(t.x) }}>
            {t.anchor === "middle" ? `${label} ${clockText(t.t)}` : clockText(t.t)}
          </span>
        ))}
      </div>
      <div className="legend num">
        {from && (
          <span>
            <i className="old" />
            Old {rangeText(from)}
          </span>
        )}
        <span>
          <i className={`new${done ? "" : " proposed"}`} />
          {done ? "New" : "Proposed"} {rangeText(to)}
        </span>
        {c.move.price !== null && (
          <span>
            <i className="mv" />
            {label} at {priceText(c.move.price)}
          </span>
        )}
      </div>
      {loaded.status === "numbers" && (
        <div className="src">Drawn from the meeting&rsquo;s own numbers: no swap history to show for this pool.</div>
      )}
    </div>
  );
}
