import assert from "node:assert/strict";
import { test } from "node:test";
import { priceFromShown, priceUnit, shownEdges, shownPrice } from "./price-unit.ts";

test("the unit names flip with the button", () => {
  assert.equal(priceUnit("ETH", "USDC", false), "USDC per ETH");
  assert.equal(priceUnit("ETH", "USDC", true), "ETH per USDC");
});

test("a flipped price is the inverse at four significant digits", () => {
  assert.equal(shownPrice(1987.4, false, 1), "1,987.4");
  assert.equal(shownPrice(2000, true, 1), "0.0005");
  assert.equal(shownPrice(0.25, true, 4), "4");
  assert.equal(shownPrice(0.0734, true, 4), "13.62");
  assert.equal(shownPrice(0, true, 4), "∞");
});

test("a typed flipped price goes back to the pool's unit", () => {
  assert.equal(priceFromShown(2100, false), 2100);
  assert.equal(priceFromShown(4, true), 0.25);
});

test("flipped, Min edits the top edge and Max the bottom, each moving the other way", () => {
  const range = { lo: 0.2, hi: 0.25 };
  assert.deepEqual(shownEdges(range, false), [
    { edge: "lo", value: 0.2, dir: 1 },
    { edge: "hi", value: 0.25, dir: 1 },
  ]);
  const [min, max] = shownEdges(range, true);
  assert.deepEqual(min, { edge: "hi", value: 0.25, dir: -1 });
  assert.deepEqual(max, { edge: "lo", value: 0.2, dir: -1 });
  // The shown Min is below the shown Max.
  assert.ok(1 / min.value < 1 / max.value);
});
