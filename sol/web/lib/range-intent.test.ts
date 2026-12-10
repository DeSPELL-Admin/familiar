import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_HALF_WIDTH, MIN_HALF_WIDTH } from "./range.ts";
import { parseRangeIntent } from "./range-intent.ts";

test("a width in percent centres on the price, and a preset's width reads as that preset", () => {
  assert.deepEqual(parseRangeIntent("±4%", 0.05), { kind: "width", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("make it +/- 2.5 percent", 0.05), { kind: "width", halfWidth: 0.025 });
  assert.deepEqual(parseRangeIntent("10%", 0.05), { kind: "preset", mode: "wide", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("3프로", 0.05), { kind: "preset", mode: "narrow", halfWidth: 0.03 });
  // The limits themselves are widths like any other.
  assert.deepEqual(parseRangeIntent("±0.5%", 0.05), { kind: "width", halfWidth: MIN_HALF_WIDTH });
  assert.deepEqual(parseRangeIntent("±50%", 0.05), { kind: "width", halfWidth: MAX_HALF_WIDTH });
});

test("narrower and wider step along the presets, a bit of either by one point", () => {
  assert.deepEqual(parseRangeIntent("narrower", 0.05), { kind: "resize", halfWidth: 0.03 });
  assert.deepEqual(parseRangeIntent("A bit narrower", 0.05), { kind: "resize", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("A bit wider", 0.05), { kind: "resize", halfWidth: 0.06 });
  assert.deepEqual(parseRangeIntent("wider please", 0.05), { kind: "resize", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("조금 좁게", 0.05), { kind: "resize", halfWidth: 0.04 });
  assert.deepEqual(parseRangeIntent("넓게", 0.03), { kind: "resize", halfWidth: 0.05 });
  // Past the ladder's ends: one small step narrower, one Balanced width wider.
  assert.deepEqual(parseRangeIntent("narrower", 0.03), { kind: "resize", halfWidth: 0.02 });
  assert.deepEqual(parseRangeIntent("wider", 0.1), { kind: "resize", halfWidth: 0.15 });
});

test("at a limit it says so instead of changing anything", () => {
  assert.deepEqual(parseRangeIntent("narrower", MIN_HALF_WIDTH), { kind: "limit", edge: "min" });
  assert.deepEqual(parseRangeIntent("a bit wider", MAX_HALF_WIDTH), { kind: "limit", edge: "max" });
  // A width past a limit is not quietly held at it: the reply names the limit and the range stays (DES-1015 review).
  assert.deepEqual(parseRangeIntent("±0.3%", 0.05), { kind: "limit", edge: "min", asked: 0.003 });
  assert.deepEqual(parseRangeIntent("0%", 0.05), { kind: "limit", edge: "min", asked: 0 });
  assert.deepEqual(parseRangeIntent("±80%", 0.05), { kind: "limit", edge: "max", asked: 0.8 });
  assert.deepEqual(parseRangeIntent("0.4프로", 0.05), { kind: "limit", edge: "min", asked: 0.004 });
});

test("preset words, and anything else is not a range change", () => {
  assert.deepEqual(parseRangeIntent("go wide", 0.05), { kind: "preset", mode: "wide", halfWidth: 0.1 });
  assert.deepEqual(parseRangeIntent("tight", 0.05), { kind: "preset", mode: "narrow", halfWidth: 0.03 });
  assert.deepEqual(parseRangeIntent("back to balanced", 0.03), { kind: "preset", mode: "balanced", halfWidth: 0.05 });
  assert.deepEqual(parseRangeIntent("what are the fees?", 0.05), { kind: "none" });
  assert.deepEqual(parseRangeIntent("   ", 0.05), { kind: "none" });
});
