import assert from "node:assert/strict";
import { test } from "node:test";
import { FactBook, renderStatement } from "./facts.ts";

test("a sign written before a negative citation is dropped, so the value shows one minus", () => {
  const book = new FactBook("F");
  book.add("projected gain", -61.9, "usd", "simulate_move", "call");
  book.add("fees", 12.5, "usd", "simulate_move", "call");
  const lookup = (id: string) => book.get(id);
  assert.equal(renderStatement("nyx", "m", "A gain of -{F1}.", lookup).text, "A gain of -$61.90.");
  assert.equal(renderStatement("nyx", "m", "A gain of {F1}.", lookup).text, "A gain of -$61.90.");
  // A sign before a positive value is the model's own words and stays.
  assert.equal(renderStatement("nyx", "m", "Fees moved +{F2}.", lookup).text, "Fees moved +$12.50.");
  assert.equal(renderStatement("nyx", "m", "{F1} to {F2}", lookup).text, "-$61.90 to $12.50");
  // A hyphen between two citations is a range, not a sign.
  book.add("lower tick", -196200, "ticks", "pool_state", "call");
  book.add("upper tick", -195600, "ticks", "pool_state", "call");
  assert.equal(renderStatement("lumen", "m", "Ticks {F3}-{F4}.", lookup).text, "Ticks -196200--195600.");
  assert.equal(renderStatement("lumen", "m", "From -{F3} (-{F4})", lookup).text, "From -196200 (-195600)");
});
