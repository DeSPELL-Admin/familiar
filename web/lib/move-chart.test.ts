import assert from "node:assert/strict";
import { test } from "node:test";
import { CHART_H, CHART_W, moveChart, moveWindow } from "./move-chart.ts";

const H = 3_600_000;
const MOVED = Date.UTC(2026, 11, 4, 8, 48);

test("the window is 8 hours before the move and up to 8 after, never past now", () => {
  assert.deepEqual(moveWindow(MOVED, MOVED + 20 * H), [MOVED - 8 * H, MOVED + 8 * H]);
  assert.deepEqual(moveWindow(MOVED, MOVED + 2 * H), [MOVED - 8 * H, MOVED + 2 * H]);
  // A move a minute old still gets half an hour to show its new range in.
  assert.deepEqual(moveWindow(MOVED, MOVED + 60_000), [MOVED - 8 * H, MOVED + 30 * 60_000]);
});

const input = {
  movedAt: MOVED,
  from: [0.05, 0.0553] as [number, number],
  to: [0.0463, 0.0512] as [number, number],
  priceAtMove: 0.0487,
  path: [
    { t: MOVED - 10 * H, price: 0.06 }, // before the window: not drawn, not in the scale
    { t: MOVED - 4 * H, price: 0.0495 },
    { t: MOVED - 1 * H, price: 0.0488 },
    { t: MOVED + 2 * H, price: 0.0481 },
  ],
  now: { t: MOVED + 17 * H, price: 0.0426 },
  nowMs: MOVED + 17 * H,
};

test("the old band ends at the move, the new band starts there, and the price runs in steps", () => {
  const c = moveChart(input);
  assert.equal(c.old?.x0, 0);
  assert.equal(c.old?.x1, CHART_W / 2);
  assert.equal(c.new.x0, CHART_W / 2);
  assert.equal(c.new.x1, CHART_W);
  assert.equal(c.move.x, CHART_W / 2);
  // Higher prices sit higher: the old range's top is above the new one's.
  assert.ok((c.old?.y0 ?? 0) < c.new.y0);
  // 16 hours across 600 units: 4 h before the move is x 150, 1 h before 262.5, 2 h after 375.
  assert.match(c.line ?? "", /^M150\.0,[\d.]+H262\.5V[\d.]+H375\.0V[\d.]+H600\.0$/);
  assert.ok(c.domain[1] < 0.06, "a swap outside the window does not stretch the scale");
});

test("the price now, after the window, sits on the right edge and stays in the scale", () => {
  const c = moveChart(input);
  assert.deepEqual([c.now?.x, c.now?.inWindow, c.now?.price], [CHART_W, false, 0.0426]);
  assert.ok((c.now?.y ?? 0) <= CHART_H && (c.now?.y ?? -1) >= 0);
  assert.ok(c.domain[0] < 0.0426);
});

test("a recent move puts now at the line's end and drops the crowded end label", () => {
  const c = moveChart({ ...input, now: { t: MOVED + H, price: 0.0481 }, nowMs: MOVED + H });
  assert.equal(c.now?.inWindow, true);
  assert.equal(c.now?.x, CHART_W);
  assert.deepEqual(
    c.times.map((t) => t.anchor),
    ["start", "middle"],
  );
  assert.equal(c.times[1]?.flush, true);
});

test("a viewer clock behind the last swap does not draw the line backwards", () => {
  // The move is 10 minutes old by the viewer's clock, but the chain already has a swap 20 minutes after it.
  const swap = { t: MOVED + 20 * 60_000, price: 0.0481 };
  const c = moveChart({ ...input, path: [...input.path.slice(0, 3), swap], now: swap, nowMs: MOVED + 10 * 60_000 });
  // 8 h 30 min across 600 units: 8 h 20 min in is x 588.2.
  assert.match(c.line ?? "", /H588\.2V[\d.]+H588\.2$/);
});

test("without swaps the picture keeps the meeting's numbers: both ranges and the price at the move", () => {
  const c = moveChart({ ...input, path: [], now: null });
  assert.equal(c.line, null);
  assert.equal(c.now, null);
  assert.ok(c.old && c.new && c.move.y !== null);
  assert.equal(c.times.length, 3);
});
