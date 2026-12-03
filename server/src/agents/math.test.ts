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
  slippageToken1,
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
  close(same.amount1, 0, 1e-9);
  const allUsd = { amount0: 0, amount1: 10_000 };
  const centered = rebalanceSwap(allUsd, P, P / 1.05, P * 1.05);
  assert.equal(centered.zeroForOne, false, "needs token0, so buys it with token1");
  assert.ok(centered.amount1 > 4_500 && centered.amount1 < 5_500, `${centered.amount1}`);
  close(centered.amountIn, centered.amount1, 1e-9);
  const allEth = rebalanceSwap({ amount0: 5, amount1: 0 }, P, P / 1.05, P * 1.05);
  assert.equal(allEth.zeroForOne, true, "sells token0");
  close(allEth.amountIn, allEth.amount1 / P, 1e-9);
});

test("slippage grows with size and vanishes for small swaps in deep liquidity", () => {
  const P = 2000;
  const swap = (amount1: number, zeroForOne: boolean) => ({
    amount1,
    amountIn: zeroForOne ? amount1 / P : amount1,
    zeroForOne,
  });
  const small = slippageToken1(swap(10, true), P, 1e9);
  const big = slippageToken1(swap(10_000, true), P, 1e4);
  assert.ok(small < 1e-3, `${small}`);
  assert.ok(big > small);
  assert.equal(slippageToken1(swap(0, false), P, 1), 0);
  assert.equal(slippageToken1(swap(100, false), P, 0), 100, "no liquidity: all lost");
});

test("slippage is for an exact input, as the vault swaps: 50 in at price 1 with liquidity 100 gets 33.33 out", () => {
  // sqrt price 1 -> 1.5 (token1 in) or 1/sqrt price 1 -> 1.5 (token0 in): 100 x (1 - 1/1.5) = 33.33 out either way.
  for (const zeroForOne of [false, true]) {
    const lost = slippageToken1({ amount1: 50, amountIn: 50, zeroForOne }, 1, 100);
    close(lost, 50 - 100 * (1 - 1 / 1.5), 1e-9);
  }
  // Never more than the input itself, however thin the liquidity.
  assert.ok(slippageToken1({ amount1: 50, amountIn: 50, zeroForOne: false }, 1, 1e-6) < 50);
});

test("a swap trimmed below the one the new range needs costs less but leaves the position short of the bought token", () => {
  const base = {
    price: 3000,
    quote: "token1" as const,
    liquidity: 2000,
    current: { Pa: 2700, Pb: 2900 },
    candidate: { Pa: 2900, Pb: 3100 },
    hold: false,
    inRangeRatio: 0.8,
    activeLiquidity: 50_000,
    volumePerHourUsd: 50_000,
    feeRate: 0.003,
    hourlyVol: 0.005,
    horizonHours: 24,
    gasUsd: 1,
  };
  const full = scoreCandidate(base);
  const trimmedSwap = {
    ...full.swap,
    amountIn: full.swap.amountIn * 0.99,
    amount1: full.swap.amount1 * 0.99,
  };
  const trimmed = scoreCandidate({ ...base, swap: trimmedSwap });
  close(trimmed.swap.amountUsd, full.swap.amountUsd * 0.99, 1e-9);
  assert.ok(trimmed.swapFeeUsd < full.swapFeeUsd);
  assert.ok(trimmed.liquidity < full.liquidity, "1% of the swap missing caps the new position");
  close(trimmed.score, trimmed.expectedFees - trimmed.expectedLvr - trimmed.moveCost, 1e-9);
  // A "trimmed" swap larger than needed, or in the other direction, is not taken.
  assert.deepEqual(scoreCandidate({ ...base, swap: { ...full.swap, amount1: full.swap.amount1 * 2 } }).swap, full.swap);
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
    quote: "token1" as const,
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

test("the same vault scores the same in USD whether the quote token is token1 or token0", () => {
  // ETH/USDC with USDC as token1 (price 2000), and the same market with USDC as token0 (price 1/2000 ETH per USDC).
  const common = {
    liquidity: 0,
    activeLiquidity: 0,
    volumePerHourUsd: 50_000,
    feeRate: 0.003,
    hourlyVol: 0.006,
    horizonHours: 24,
    gasUsd: 0.5,
    hold: false,
    inRangeRatio: 0.8,
  };
  const usdcIsToken1 = scoreCandidate({
    ...common,
    quote: "token1",
    price: 2000,
    idle: { amount0: 2, amount1: 1000 },
    current: { Pa: 1800, Pb: 2200 },
    candidate: { Pa: 1900, Pb: 2100 },
  });
  const usdcIsToken0 = scoreCandidate({
    ...common,
    quote: "token0",
    price: 1 / 2000,
    idle: { amount0: 1000, amount1: 2 },
    current: { Pa: 1 / 2200, Pb: 1 / 1800 },
    candidate: { Pa: 1 / 2100, Pb: 1 / 1900 },
  });
  close(usdcIsToken1.vaultValue, 5000, 1e-9);
  close(usdcIsToken0.vaultValue, 5000, 1e-9);
  close(usdcIsToken0.swap.amountUsd, usdcIsToken1.swap.amountUsd, 1e-9);
  assert.notEqual(usdcIsToken0.swap.zeroForOne, usdcIsToken1.swap.zeroForOne, "the sold token is the other index");
  close(usdcIsToken0.swapFeeUsd, usdcIsToken1.swapFeeUsd, 1e-9);
  close(usdcIsToken0.expectedLvr, usdcIsToken1.expectedLvr, 1e-9);
  close(usdcIsToken0.score, usdcIsToken1.score, 1e-9);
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
