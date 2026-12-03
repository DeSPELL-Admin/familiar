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

test("a range on one side of the price sells the whole of one token, never more than the vault holds", () => {
  const HBAR_USD: PoolTokens = {
    token0: { address: A, symbol: "tHBAR", decimals: 18 },
    token1: { address: B, symbol: "tUSD", decimals: 18 },
    quote: "token1",
  };
  let seed = 829;
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  let sold = 0;
  for (const tick of [-12690, 78240]) {
    for (let i = 0; i < 300; i++) {
      const amount0 = BigInt(Math.floor(next() * 10 ** (6 + (i % 14)))) + 1n;
      const amount1 = BigInt(Math.floor(next() * 1e21)) + 10n ** 20n;
      const v = vaultAt(1, {
        holdings: { amount0, amount1 },
        pool: { ...vaultAt(1).pool, sqrtPriceX96: sqrtAt(tick) },
      });
      const price = 1.0001 ** tick;
      const worth = Number(amount0) * price + Number(amount1);
      // All below the price: everything into token1, so all token0 is sold. All above: the other way. Never more than
      // the vault holds, and what stays behind is worth under two billionths of the vault. (When the token to sell is
      // dust, float noise can pick the other way: that swap must be dust too.)
      const down = swapInto(v, HBAR_USD, { tickLower: tick - 2000, tickUpper: tick - 1800 });
      const sold0 = down.zeroForOne ? down.amountIn : 0n;
      assert.ok(sold0 <= amount0, `tick ${tick}: sells ${sold0} of ${amount0}`);
      assert.ok(Number(amount0 - sold0) * price <= worth * 2e-9, `tick ${tick}: keeps ${amount0 - sold0}`);
      if (!down.zeroForOne)
        assert.ok(Number(down.amountIn) <= worth * 2e-9, `tick ${tick}: sells ${down.amountIn} token1`);
      const up = swapInto(v, HBAR_USD, { tickLower: tick + 1800, tickUpper: tick + 2000 });
      const sold1 = up.zeroForOne ? 0n : up.amountIn;
      assert.ok(sold1 <= amount1, `tick ${tick}: sells ${sold1} of ${amount1}`);
      assert.ok(Number(amount1 - sold1) <= worth * 2e-9, `tick ${tick}: keeps ${amount1 - sold1}`);
      if (up.zeroForOne)
        assert.ok(Number(up.amountIn) * price <= worth * 2e-9, `tick ${tick}: sells ${up.amountIn} token0`);
      sold += 2;
    }
  }
  assert.equal(sold, 1200);
});
