import assert from "node:assert/strict";
import { test } from "node:test";
import {
  driftPct,
  type FollowPoolState,
  planFollowSwap,
  priceToSqrtPriceX64,
  sqrtPriceX64ToPrice,
} from "./pool-math.ts";

const Q64 = 2 ** 64;

function pool(price: number, liquidity = 10n ** 12n, feeRate = 2000): FollowPoolState {
  return { sqrtPriceX64: priceToSqrtPriceX64(price, 9, 6), liquidity, feeRate, decimalsA: 9, decimalsB: 6 };
}

/** Where an exact-in swap of `amount` leaves the price inside one range (what the Whirlpool program does). */
function priceAfter(state: FollowPoolState, input: "a" | "b", amount: bigint): number {
  const L = Number(state.liquidity);
  const s0 = Number(state.sqrtPriceX64) / Q64;
  const net = Number(amount) * (1 - state.feeRate / 1_000_000);
  const s1 = input === "b" ? s0 + net / L : 1 / (1 / s0 + net / L);
  return s1 * s1 * 10 ** (state.decimalsA - state.decimalsB);
}

const open = { deadbandPct: 0.15, maxInputA: 2n ** 63n, maxInputB: 2n ** 63n };

test("sqrt price and price convert both ways (SOL 9 decimals, USDC 6)", () => {
  for (const price of [0.5, 59.83, 142.38, 1000]) {
    const back = sqrtPriceX64ToPrice(priceToSqrtPriceX64(price, 9, 6), 9, 6);
    assert.ok(Math.abs(back / price - 1) < 1e-12, `${price} -> ${back}`);
  }
});

test("drift is signed percent of the reference", () => {
  assert.equal(driftPct(101, 100).toFixed(6), "1.000000");
  assert.equal(driftPct(146.1, 142.4).toFixed(2), "2.60");
  assert.ok(driftPct(99, 100) < 0);
});

test("no swap within the deadband", () => {
  assert.equal(planFollowSwap(pool(100), 100.1, open), null);
  assert.equal(planFollowSwap(pool(100), 99.9, open), null);
});

test("pool below the reference: sells USDC and lands on the reference", () => {
  const state = pool(97.4);
  const plan = planFollowSwap(state, 100, open);
  assert.ok(plan);
  assert.equal(plan.input, "b");
  assert.equal(plan.capped, false);
  assert.ok(Math.abs(driftPct(priceAfter(state, "b", plan.amount), 100)) < 1e-6);
});

test("pool above the reference: sells SOL and lands on the reference", () => {
  const state = pool(102.6);
  const plan = planFollowSwap(state, 100, open);
  assert.ok(plan);
  assert.equal(plan.input, "a");
  assert.ok(Math.abs(driftPct(priceAfter(state, "a", plan.amount), 100)) < 1e-6);
});

test("the fee is grossed up: a higher fee needs a larger input", () => {
  const low = planFollowSwap(pool(100, 10n ** 12n, 100), 101, open);
  const high = planFollowSwap(pool(100, 10n ** 12n, 3000), 101, open);
  assert.ok(low && high && high.amount > low.amount);
});

test("the per-swap cap limits the input and is reported", () => {
  const plan = planFollowSwap(pool(90), 100, { ...open, maxInputB: 1_000_000n });
  assert.deepEqual(plan && { input: plan.input, amount: plan.amount, capped: plan.capped }, {
    input: "b",
    amount: 1_000_000n,
    capped: true,
  });
});

test("an empty pool or a bad target", () => {
  assert.equal(planFollowSwap(pool(100, 0n), 120, open), null);
  assert.throws(() => planFollowSwap(pool(100), 0, open));
});
