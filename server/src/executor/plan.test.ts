import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "@familiar/shared";
import { AGENT_WINDOW, buildMoveRequest, judgeMove } from "./encode.ts";
import { limitOf } from "./limits.ts";
import { fitMove, moveView, type PoolTokens, poolPrice, quoteOf, swapInto } from "./plan.ts";
import type { VaultSnapshot } from "./vault.ts";

const A = "0x00000000000000000000000000000000000000a1" as Hex;
const B = "0x00000000000000000000000000000000000000b2" as Hex;
const sqrtAt = (tick: number) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 96));
const ETH_USD: PoolTokens = {
  token0: { address: A, symbol: "tETH", decimals: 18 },
  token1: { address: B, symbol: "tUSD", decimals: 18 },
  quote: "token1",
};

/** A Tier `tier` vault around tick 78240 (about 2,500 tUSD per tETH), range ±100 ticks, half in each token. */
function vaultAt(tier: number, extra: Partial<VaultSnapshot> = {}): VaultSnapshot {
  const cooldowns: [number, number, number] = [3600, 1800, 600];
  return {
    chain: "unichain-sepolia",
    vault: A,
    blockNumber: 100n,
    timestamp: 1_800_000_000n,
    owner: A,
    agent: B,
    tier,
    cooldowns,
    limit: limitOf(tier, cooldowns),
    lastMoveAt: 0n,
    nonce: 3n,
    hasRange: true,
    range: { tickLower: 78140, tickUpper: 78340 },
    liquidity: 1n,
    holdings: { amount0: 10n ** 18n, amount1: 2500n * 10n ** 18n },
    idle: { amount0: 0n, amount1: 0n },
    pool: {
      manager: A,
      id: "0x01" as Hex,
      token0: A,
      token1: B,
      fee: 3000,
      tickSpacing: 10,
      hooks: B,
      sqrtPriceX96: sqrtAt(78240),
      tick: 78240,
    },
    ...extra,
  };
}

test("the quote token is the dollar one, whichever side of the pool it is on", () => {
  assert.equal(quoteOf("tETH", "tUSD"), "token1");
  assert.equal(quoteOf("USDC", "WETH"), "token0");
  assert.equal(quoteOf("tHBAR", "tETH"), "token1");
});

test("the view prints prices quote per base and money in the quote, from the exact limit check", () => {
  const v = vaultAt(1);
  const to = { tickLower: 78540, tickUpper: 78740 };
  const m = buildMoveRequest(v, to, swapInto(v, ETH_USD, to), AGENT_WINDOW);
  const judged = judgeMove(v, m);
  const view = moveView(v, ETH_USD, m, judged);
  assert.equal(view.base, "tETH");
  assert.equal(view.quote, "tUSD");
  assert.ok(Math.abs(view.price - 2499) < 2, `price ${view.price}`);
  assert.ok(view.from.min < view.price && view.price < view.from.max);
  assert.ok(view.to.min > view.from.max, "the plan is above today's range");
  assert.equal(view.shift, 2, "both edges move two widths");
  assert.equal(view.shiftMax, 1);
  assert.equal(view.limitBps, 1000);
  assert.ok(Math.abs(view.vault - 4999) < 5, `vault ${view.vault}`);
  assert.ok(Math.abs(view.swapMax - view.vault / 10) < 1e-6);
  assert.equal(view.violation?.error, "MoveWidthExceeded");
  assert.match(view.violation?.reason ?? "", /\w/);
  assert.equal(view.cooldownLeft, 0);

  // The same pool with the dollar as token0: the price and the range flip, the money stays the same.
  const flipped: PoolTokens = {
    token0: { ...ETH_USD.token1 },
    token1: { ...ETH_USD.token0 },
    quote: "token0",
  };
  const inverse = moveView(v, flipped, m, judged);
  assert.equal(inverse.base, "tETH");
  assert.ok(Math.abs(inverse.price - 1 / poolPrice(v.pool.sqrtPriceX96, flipped)) < 1e-9);
  assert.ok(Math.abs(inverse.from.min - 1 / view.from.max) < 1e-9);
});

test("shrink to fit finds the largest same-width move toward the plan that the tier lets the agent make alone", () => {
  const v = vaultAt(1);
  const target = { tickLower: 78540, tickUpper: 78740 };
  const found = fitMove(v, ETH_USD, target, AGENT_WINDOW);
  assert.ok(found.fit, "reason" in found ? found.reason : "");
  const { to, judged } = found.fit;
  assert.equal(judged.violation, "0x");
  assert.ok(judged.inWindow);
  assert.equal(to.tickUpper - to.tickLower, 200, "same width");
  const shift = to.tickLower - v.range.tickLower;
  assert.ok(shift > 0 && shift <= 200 && shift % 10 === 0, `shift ${shift}`);
  // One tick spacing further does not fit.
  const next = { tickLower: to.tickLower + 10, tickUpper: to.tickUpper + 10 };
  const further = judgeMove(v, buildMoveRequest(v, next, swapInto(v, ETH_USD, next), AGENT_WINDOW));
  assert.notEqual(further.violation, "0x");

  // Downward plans shrink downward.
  const down = fitMove(v, ETH_USD, { tickLower: 77740, tickUpper: 77940 }, AGENT_WINDOW);
  assert.ok(down.fit && down.fit.to.tickLower < v.range.tickLower);
});

test("no shrink at Tier 0, during the wait between moves, or for a plan that does not move the centre", () => {
  const target = { tickLower: 78540, tickUpper: 78740 };
  assert.deepEqual(fitMove(vaultAt(0), ETH_USD, target, AGENT_WINDOW), {
    fit: null,
    reason: "at Tier 0 every move needs your signature",
  });
  const waiting = vaultAt(1, { lastMoveAt: 1_800_000_000n - 600n });
  assert.deepEqual(fitMove(waiting, ETH_USD, target, AGENT_WINDOW), {
    fit: null,
    reason: "the wait between moves has 3000 s left",
  });
  const narrower = fitMove(vaultAt(1), ETH_USD, { tickLower: 78190, tickUpper: 78290 }, AGENT_WINDOW);
  assert.equal(narrower.fit, null);
});
