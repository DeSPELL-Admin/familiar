import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backtestInRange,
  centeredRange,
  expectedExitHours,
  feeMultipleVsWide,
  geometricTwap,
  humanLiquidity,
  moveThreshold,
  positionAmounts,
  positionValue,
  priceToTick,
  realizedVolatility,
  rebalanceSwap,
  scoreCandidate,
  slippageUsd,
  tickToPrice,
  valuePerLiquidity,
} from "./math.ts";

const close = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${actual} != ${expected}`);

test("tick and price convert both ways with token decimals", () => {
  const d = { decimals0: 18, decimals1: 6 };
  const tick = priceToTick(2000, d);
  close(tickToPrice(tick, d), 2000);
  close(tickToPrice(0, { decimals0: 6, decimals1: 6 }), 1);
});

test("human liquidity scales raw liquidity by the decimals", () => {
  close(humanLiquidity(10n ** 12n, { decimals0: 6, decimals1: 6 }), 1e6);
  close(humanLiquidity("1000000000000", { decimals0: 6, decimals1: 6 }), 1e6);
});

test("position value matches L(2 sqrt P - sqrt Pa - P / sqrt Pb) inside the range", () => {
  const [P, Pa, Pb, L] = [2000, 1800, 2200, 10];
  const a = positionAmounts(L, P, Pa, Pb);
  close(a.amount0 * P + a.amount1, L * (2 * Math.sqrt(P) - Math.sqrt(Pa) - P / Math.sqrt(Pb)));
  close(positionValue(L, P, Pa, Pb), L * valuePerLiquidity(P, Pa, Pb));
});

test("outside the range the position holds one token", () => {
  assert.equal(positionAmounts(10, 1700, 1800, 2200).amount1, 0);
  assert.equal(positionAmounts(10, 2300, 1800, 2200).amount0, 0);
});

test("rebalance swap is zero for the same range and about half the value from one-sided holdings", () => {
  const P = 2000;
  const same = rebalanceSwap(positionAmounts(10, P, 1900, 2100), P, 1900, 2100);
  close(same.amountUsd, 0, 1e-9);
  const allUsd = { amount0: 0, amount1: 10_000 };
  const centered = rebalanceSwap(allUsd, P, P / 1.05, P * 1.05);
  assert.equal(centered.zeroForOne, false, "needs token0, so buys it with token1");
  assert.ok(centered.amountUsd > 4_500 && centered.amountUsd < 5_500, `${centered.amountUsd}`);
});

test("slippage grows with size and vanishes for small swaps in deep liquidity", () => {
  const P = 2000;
  const small = slippageUsd({ amountUsd: 10, zeroForOne: true }, P, 1e9);
  const big = slippageUsd({ amountUsd: 10_000, zeroForOne: true }, P, 1e4);
  assert.ok(small < 1e-3, `${small}`);
  assert.ok(big > small);
  assert.equal(slippageUsd({ amountUsd: 0, zeroForOne: false }, P, 1), 0);
  assert.equal(slippageUsd({ amountUsd: 100, zeroForOne: false }, P, 0), 100, "no liquidity: all lost");
});

test("realized volatility and TWAP", () => {
  assert.equal(realizedVolatility([100, 100, 100, 100]), 0);
  const up = Math.log(1.01);
  const alternating = [100, 101, 100, 101, 100];
  close(realizedVolatility(alternating), Math.sqrt((4 * up ** 2) / 3), 1e-6);
  close(geometricTwap([100, 400]), 200);
});

test("backtest counts hours inside a range placed relative to each start price", () => {
  const flat = Array.from({ length: 100 }, () => 100);
  assert.deepEqual(backtestInRange(flat, 0.95, 1.05, 24, 0.01), { ratio: 1, samples: 76, method: "rolling-backtest" });
  assert.equal(backtestInRange(flat, 1.1, 1.2, 24, 0.01).ratio, 0);
  const short = backtestInRange([100, 101, 100], 0.95, 1.05, 24, 0.01);
  assert.equal(short.method, "exit-time-approx");
  assert.ok(short.ratio > 0 && short.ratio <= 1);
});

test("expected exit time is w^2 / sigma^2 for a centered range and 0 outside it", () => {
  const w = 0.05;
  close(expectedExitHours(Math.exp(-w), Math.exp(w), 0.01), w ** 2 / 0.01 ** 2);
  assert.equal(expectedExitHours(1.1, 1.2, 0.01), 0);
});

test("a narrower range has a higher fee multiple than wide", () => {
  const P = 2000;
  close(feeMultipleVsWide(P, P * 0.9, P * 1.1, 1, 1), 1);
  assert.ok(feeMultipleVsWide(P, P * 0.97, P * 1.03, 1, 1) > 3);
});

test("hold out of range earns nothing and costs nothing; a move pays its costs", () => {
  const base = {
    price: 2100,
    liquidity: 100,
    current: { Pa: 1900, Pb: 2050 },
    activeLiquidity: 1e6,
    volumePerHourUsd: 50_000,
    feeRate: 0.003,
    hourlyVol: 0.006,
    horizonHours: 24,
    gasUsd: 0.5,
  };
  const hold = scoreCandidate({ ...base, candidate: base.current, hold: true, inRangeRatio: 0 });
  assert.equal(hold.expectedFees, 0);
  assert.equal(hold.expectedLvr, 0);
  assert.equal(hold.score, 0);
  const move = scoreCandidate({ ...base, candidate: { Pa: 2000, Pb: 2200 }, hold: false, inRangeRatio: 0.8 });
  assert.ok(move.swap.amountUsd > 0);
  close(move.moveCost, move.gasUsd + move.swapFeeUsd + move.slippageUsd);
  assert.ok(move.expectedFees > 0 && move.expectedLvr > 0);
  close(move.score, move.expectedFees - move.expectedLvr - move.moveCost);
});

test("threshold is the larger of twice the move cost and 0.1% of the vault", () => {
  assert.equal(moveThreshold(3, 1000), 6);
  assert.equal(moveThreshold(0.1, 10_000), 10);
});

test("centered ranges keep the exact width on the tick spacing", () => {
  for (const center of [-12345.6, 0, 199_999.4]) {
    const r = centeredRange(center, 960, 60);
    assert.equal(r.tickUpper - r.tickLower, 960);
    assert.ok(r.tickLower % 60 === 0);
  }
  assert.ok(Object.is(centeredRange(-10, 960, 60).tickLower, -480));
});
