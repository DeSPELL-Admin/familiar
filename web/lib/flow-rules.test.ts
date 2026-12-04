import assert from "node:assert/strict";
import { test } from "node:test";
import { isAmount } from "./deposit.ts";
import { amount, amountInputText } from "./format.ts";
import { POOLS } from "./pools.ts";
import { halfWidthOf, rangeAround, rangeCentre, relativeHalfWidth, widthAllowed } from "./range.ts";
import { parseRangeIntent } from "./range-intent.ts";
import { signSteps } from "./vault-client.ts";
import { isStoredVault } from "./vault-store.ts";

test("'narrower' and 'wider' from Balanced move a preset on both pools at their real price decimals", () => {
  for (const p of POOLS) {
    const balanced = rangeAround(p.price, 0.05, p.priceDecimals);
    const read = halfWidthOf(balanced, p.price);
    const narrower = parseRangeIntent("narrower", read);
    assert.deepEqual(narrower, { kind: "resize", halfWidth: 0.03 }, p.id);
    assert.notDeepEqual(rangeAround(p.price, 0.03, p.priceDecimals), balanced, p.id);
    assert.deepEqual(parseRangeIntent("wider", read), { kind: "resize", halfWidth: 0.1 }, p.id);
  }
});

test("isAmount accepts plain decimals and rejects negatives, words and blanks", () => {
  for (const ok of ["0.25", "500", ".5", "3.", " 12 "]) assert.ok(isAmount(ok), ok);
  for (const bad of ["", "-1", "abc", "1e3", "1,000", "0x10", "1.2.3"]) assert.ok(!isAmount(bad), bad);
});

test("isStoredVault drops entries missing fields the screens read", () => {
  const good = {
    id: "eth-usdc-abc",
    owner: "0xaaaa",
    vault: "0x1234",
    chain: "unichain-sepolia",
    depositTx: "0xdead",
    poolId: "eth-usdc",
    preset: 2,
    tier: 0,
    simulated: true,
    createdAt: "2026-12-04T00:00:00.000Z",
    amounts: [1, 2],
    range: { lo: 1, hi: 2 },
    agent: { address: "0x1", agentId: 1, registrations: [{ chain: "hedera-testnet", txHash: "0xbeef" }] },
  };
  assert.ok(isStoredVault(good));
  assert.ok(isStoredVault({ ...good, price: 1690.5 }), "the price at opening is kept");
  for (const [why, bad] of [
    ["no owner", { ...good, owner: undefined }],
    ["preset out of range", { ...good, preset: 9 }],
    ["no range", { ...good, range: null }],
    ["agent without address", { ...good, agent: { agentId: 1, registrations: [] } }],
    ["agent id not a number", { ...good, agent: { ...good.agent, agentId: "12" } }],
    ["amount is null", { ...good, amounts: [1, null] }],
    ["amount is a string", { ...good, amounts: ["1", 2] }],
    ["registration without hash", { ...good, agent: { ...good.agent, registrations: [{ chain: "x" }] } }],
    ["price is a string", { ...good, price: "1690" }],
    ["price is zero", { ...good, price: 0 }],
    ["not an object", null],
  ] as const) {
    assert.ok(!isStoredVault(bad), why);
  }
});

test("at the narrowest (±0.5%) 'narrower' says so instead of widening; at ±50% 'wider' says so", () => {
  for (const text of ["좀 더 좁게 해 줘", "narrower", "a bit narrower"]) {
    assert.deepEqual(parseRangeIntent(text, 0.005), { kind: "limit", edge: "min" }, text);
  }
  // ±0.5% read back from rounded edges (ETH 1,977–1,997 is ±0.503%) is still the narrowest.
  const read = relativeHalfWidth(rangeAround(1987.4, 0.005, 0), 1987.4, "custom");
  assert.ok(read > 0.005, `${read}`);
  assert.deepEqual(parseRangeIntent("좀 더 좁게 해 줘", read), { kind: "limit", edge: "min" });
  assert.deepEqual(parseRangeIntent("a bit narrower", 0.012), { kind: "resize", halfWidth: 0.005 });
  assert.deepEqual(parseRangeIntent("narrower", 0.012), { kind: "resize", halfWidth: 0.005 });
  assert.deepEqual(parseRangeIntent("wider", 0.5), { kind: "limit", edge: "max" });
  assert.deepEqual(parseRangeIntent("wider", 0.48), { kind: "resize", halfWidth: 0.5 });
});

test("'a bit narrower' on a custom range keeps its centre (a range above the price stays above it)", () => {
  const price = 1987.4;
  const custom = { lo: 2100, hi: 2200 };
  const w = relativeHalfWidth(custom, price, "custom");
  const intent = parseRangeIntent("a bit narrower", w);
  assert.equal(intent.kind, "resize");
  if (intent.kind !== "resize") return;
  const next = rangeAround(rangeCentre(custom, price, "custom"), intent.halfWidth, 0);
  assert.equal((next.lo + next.hi) / 2, 2150);
  assert.ok(next.lo > price && next.hi - next.lo < custom.hi - custom.lo, JSON.stringify(next));
  // A preset still steps around the price.
  assert.equal(rangeCentre(rangeAround(price, 0.05, 0), price, "balanced"), price);
  assert.equal(relativeHalfWidth(rangeAround(price, 0.05, 0), price, "balanced"), 0.05);
});

test("token amounts never show a non-zero amount as 0", () => {
  assert.equal(amount(0.001, 2), "0.001");
  assert.equal(amount(0.0012345, 2), "0.00123");
  assert.equal(amount(0, 2), "0.00");
  assert.equal(amount(511.87, 2), "511.87");
});

test("a one-sided deposit (range above the price) approves only the token it takes", () => {
  const pool = POOLS.find((p) => p.id === "eth-usdc");
  assert.ok(pool);
  const base = { pool, range: { lo: 2100, hi: 2200 }, preset: 2 as const, slippage: 0.005, owner: "0x1" as const };
  assert.deepEqual(
    signSteps({ ...base, amounts: [0.5, 0] }).map((s) => [s.kind, s.token ?? null]),
    [
      ["approve", 0],
      ["deposit", null],
    ],
  );
  const steps = signSteps({ ...base, amounts: [0.25, 0.001] });
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["approve", "approve", "deposit"],
  );
  assert.ok(JSON.stringify(steps).includes("0.001 USDC"), JSON.stringify(steps));
});

test("typed or dragged edges follow the same ±0.5%..±50% limit as the chat, around the range's own centre", () => {
  assert.ok(!widthAllowed({ lo: 500, hi: 2087 }), "±61% is too wide");
  assert.ok(widthAllowed({ lo: 1000, hi: 3000 }), "±50% is the widest");
  assert.ok(widthAllowed({ lo: 1977, hi: 1997 }), "±0.5% (rounded) is the narrowest");
  assert.ok(!widthAllowed({ lo: 1985, hi: 1990 }), "±0.13% is too narrow");
  assert.ok(widthAllowed(rangeAround(1987.4, 0.5, 0)) && widthAllowed(rangeAround(0.2814, 0.005, 4)));
});

test("amount boxes keep a tiny amount visible after typing ends", () => {
  assert.equal(amountInputText(0.001, 2), "0.001");
  assert.equal(amountInputText(0.000000401, 4), "0.000000401");
  assert.equal(amountInputText(0, 2), "0.00");
  assert.equal(amountInputText(2480, 2), "2480.00");
});
