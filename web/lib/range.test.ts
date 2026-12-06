import assert from "node:assert/strict";
import { test } from "node:test";
import { balanceFrom, depositValue, splitValue, token0Share } from "./deposit.ts";
import { sampleHistory } from "./price-history.ts";
import {
  amountsPerLiquidity,
  chartWindow,
  feeMultiplierVsWide,
  halfWidthOf,
  modeOf,
  priceBars,
  priceHistogram,
  RANGE_PRESETS,
  rangeAround,
  timeInRange,
} from "./range.ts";
import { parseRangeIntent } from "./range-intent.ts";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("presets follow the plan: Wide ±10%, Balanced ±5%, Narrow ±3%", () => {
  assert.equal(RANGE_PRESETS.wide.halfWidth, 0.1);
  assert.equal(RANGE_PRESETS.balanced.halfWidth, 0.05);
  assert.equal(RANGE_PRESETS.narrow.halfWidth, 0.03);
});

test("rangeAround rounds edges to the pool's decimals and modeOf finds the preset back", () => {
  const r = rangeAround(1987.4, 0.05, 0);
  assert.deepEqual(r, { lo: 1888, hi: 2087 });
  assert.equal(modeOf(r, 1987.4, 0), "balanced");
  assert.equal(modeOf({ lo: 1900, hi: 2087 }, 1987.4, 0), "custom");
  near(halfWidthOf({ lo: 90, hi: 110 }, 100), 0.1);
});

test("timeInRange counts samples in [lo, hi)", () => {
  const prices = [90, 95, 100, 105, 110];
  assert.equal(timeInRange(prices, { lo: 95, hi: 110 }), 3 / 5);
  assert.equal(timeInRange([], { lo: 0, hi: 1 }), 0);
});

test("priceHistogram shares add up to 1 and clamp outliers to the edge bins", () => {
  const bins = priceHistogram([50, 100, 100, 101, 200], 100, 0.1, 10);
  assert.equal(bins.length, 10);
  near(
    bins.reduce((a, b) => a + b.share, 0),
    1,
  );
  assert.equal(bins[0]?.share, 1 / 5);
  assert.equal(bins[9]?.share, 1 / 5);
  near(bins[0]?.from ?? 0, 90);
  near(bins[9]?.to ?? 0, 110);
});

test("priceBars spans the window, scales the busiest slice to the tallest bar, and gives none without prices", () => {
  const bars = priceBars([95, 100, 100, 100, 101], 90, 110, 10, 100);
  assert.equal(bars.length, 10);
  near(bars[0]?.from ?? 0, 90);
  near(bars[9]?.to ?? 0, 110);
  // 100 and 101 share the slice [100, 102): four of five samples, the busiest.
  assert.equal(bars[5]?.height, 100);
  assert.equal(bars[2]?.height, 25);
  assert.equal(bars[8]?.height, 2, "an empty slice keeps a 2-unit stub");
  assert.deepEqual(priceBars([], 90, 110, 10, 100), []);
  assert.deepEqual(priceBars([100], 110, 90, 10, 100), [], "an empty window");
});

test("chartWindow keeps ±12% around the price and room past both ranges", () => {
  const tight = chartWindow(100, { lo: 98, hi: 102 });
  near(tight.min, 88);
  near(tight.max, 112);
  const w = chartWindow(100, { lo: 80, hi: 120 }, { lo: 60, hi: 70 });
  assert.equal(w.min, 50);
  assert.equal(w.max, 130);
  assert.equal(chartWindow(1, { lo: 0.1, hi: 3 }).min, 0, "never below zero");
});

test("amountsPerLiquidity: all token0 below the range, all token1 above it", () => {
  const r = { lo: 100, hi: 121 };
  assert.equal(amountsPerLiquidity(90, r).y, 0);
  assert.equal(amountsPerLiquidity(130, r).x, 0);
  const mid = amountsPerLiquidity(110, r);
  assert.ok(mid.x > 0 && mid.y > 0);
});

test("fee multiplier: Wide is ×1, narrower ranges earn more while price stays inside", () => {
  const flat = Array.from({ length: 100 }, () => 100);
  near(feeMultiplierVsWide(flat, 100, rangeAround(100, 0.1, 6), 6), 1);
  const balanced = feeMultiplierVsWide(flat, 100, rangeAround(100, 0.05, 6), 6);
  const narrow = feeMultiplierVsWide(flat, 100, rangeAround(100, 0.03, 6), 6);
  assert.ok(balanced > 1.9 && balanced < 2.1, `balanced ${balanced}`);
  assert.ok(narrow > balanced, `narrow ${narrow}`);
});

test("fee multiplier drops when the price spends time outside a narrow range", () => {
  const swingy = [...Array.from({ length: 50 }, () => 100), ...Array.from({ length: 50 }, () => 106)];
  const narrowFlat = feeMultiplierVsWide(
    Array.from({ length: 100 }, () => 100),
    100,
    rangeAround(100, 0.03, 6),
    6,
  );
  const narrowSwingy = feeMultiplierVsWide(swingy, 100, rangeAround(100, 0.03, 6), 6);
  near(narrowSwingy, narrowFlat / 2, 1e-6);
});

test("sample history is deterministic and spreads around the current price", () => {
  const a = sampleHistory(1987.4, "eth-usdc");
  const b = sampleHistory(1987.4, "eth-usdc");
  assert.deepEqual(a, b);
  assert.equal(a.length, 7 * 288);
  const inWide = timeInRange(a, rangeAround(1987.4, 0.1, 0));
  const inBalanced = timeInRange(a, rangeAround(1987.4, 0.05, 0));
  const inNarrow = timeInRange(a, rangeAround(1987.4, 0.03, 0));
  assert.ok(inWide > 0.9, `in wide ${inWide}`);
  assert.ok(inWide > inBalanced && inBalanced > inNarrow, `${inWide} ${inBalanced} ${inNarrow}`);
});

test("parseRangeIntent: 'a bit narrower' steps one point, 'narrower' jumps a preset", () => {
  assert.deepEqual(parseRangeIntent("a bit narrower", 0.05), { kind: "resize", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("좀 더 좁게 해 줘", 0.05), { kind: "resize", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("narrower please", 0.05), { kind: "resize", halfWidth: 0.03 });
  assert.deepEqual(parseRangeIntent("wider", 0.05), { kind: "resize", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("조금 넓게", 0.03), { kind: "resize", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("narrower", 0.03), { kind: "resize", halfWidth: 0.02 });
});

test("parseRangeIntent: explicit percent, preset words and unrelated text", () => {
  assert.deepEqual(parseRangeIntent("make it ±2%", 0.05), { kind: "width", halfWidth: 0.02 });
  assert.deepEqual(parseRangeIntent("10%", 0.05), { kind: "preset", mode: "wide", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("go wide", 0.05), { kind: "preset", mode: "wide", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("back to balanced", 0.03), { kind: "preset", mode: "balanced", halfWidth: 0.05 });
  assert.deepEqual(parseRangeIntent("0.1%", 0.05), { kind: "width", halfWidth: 0.005 });
  assert.deepEqual(parseRangeIntent("what are fees?", 0.05), { kind: "none" });
});

test("deposit: one side fills the other for the range, and the split matches the value", () => {
  const r = rangeAround(2000, 0.05, 0);
  const [eth, usdc] = balanceFrom(0, 1, 2000, r);
  assert.equal(eth, 1);
  assert.ok(usdc > 1500 && usdc < 2500, `usdc ${usdc}`);
  const back = balanceFrom(1, usdc, 2000, r);
  near(back[0], 1, 1e-9);
  const split = splitValue(1000, 2000, r);
  near(depositValue(split, 2000), 1000, 1e-6);
  const share = token0Share(split, 2000);
  assert.ok(share > 0.4 && share < 0.6, `share ${share}`);
});
