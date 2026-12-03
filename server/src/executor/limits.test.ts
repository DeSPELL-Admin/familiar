import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeErrorResult } from "viem";
import { FAMILIAR_ERRORS } from "../agents/revert.ts";
import {
  checkLimits,
  inToken1,
  limitOf,
  type MoveFacts,
  shareBps,
  token0ValueX64,
  vaultValuation,
  vaultViolation,
} from "./limits.ts";

const Q64 = 2n ** 64n;
const COOLDOWNS: [number, number, number] = [1800, 900, 300];
const decoded = (hex: `0x${string}`) => decodeErrorResult({ abi: FAMILIAR_ERRORS, data: hex });

/** A tier 1 move that fits: same width (200), shifted 100 ticks, a 5% swap, cooldown over. */
const fits = (over: Partial<MoveFacts> = {}): MoveFacts => ({
  fromLower: -100,
  fromUpper: 100,
  toLower: 0,
  toUpper: 200,
  swapX64: 5n * Q64,
  vaultX64: 100n * Q64,
  lastMoveAt: 1_000n,
  at: 1_000n + 1800n,
  ...over,
});

test("tier limits are the contract's table", () => {
  assert.deepEqual(limitOf(0, COOLDOWNS), { shareBps: 0, moveMultiple: 0, cooldown: 0 });
  assert.deepEqual(limitOf(1, COOLDOWNS), { shareBps: 1000, moveMultiple: 1, cooldown: 1800 });
  assert.deepEqual(limitOf(2, COOLDOWNS), { shareBps: 2500, moveMultiple: 2, cooldown: 900 });
  assert.deepEqual(limitOf(3, COOLDOWNS), { shareBps: 5000, moveMultiple: 4, cooldown: 300 });
  assert.throws(() => limitOf(4, COOLDOWNS));
});

test("a move inside the tier passes; each limit fails with the library's error and arguments", () => {
  const tier1 = limitOf(1, COOLDOWNS);
  assert.equal(checkLimits(tier1, fits()), "0x");
  assert.equal(decoded(checkLimits(limitOf(0, COOLDOWNS), fits())).errorName, "SignatureRequired");

  const cooldown = decoded(checkLimits(tier1, fits({ at: 1_000n + 1799n })));
  assert.equal(cooldown.errorName, "CooldownActive");
  assert.deepEqual(cooldown.args, [2800n]);
  // Never moved: no cooldown at all.
  assert.equal(checkLimits(tier1, fits({ lastMoveAt: 0n, at: 1n })), "0x");

  const width = decoded(checkLimits(tier1, fits({ toUpper: 210 })));
  assert.equal(width.errorName, "WidthChanged");
  assert.deepEqual(width.args, [210, 200]);

  // Shift is |toLower - fromLower| against multiple x width: 200 passes at tier 1, 210 does not.
  assert.equal(checkLimits(tier1, fits({ toLower: 100, toUpper: 300 })), "0x");
  const shift = decoded(checkLimits(tier1, fits({ toLower: 110, toUpper: 310 })));
  assert.equal(shift.errorName, "MoveWidthExceeded");
  assert.deepEqual(shift.args, [210, 200]);
  assert.equal(checkLimits(limitOf(2, COOLDOWNS), fits({ toLower: 110, toUpper: 310 })), "0x");

  // Share rounds up: 10% exactly passes, a hair more reads 1001 bps.
  assert.equal(checkLimits(tier1, fits({ swapX64: 10n * Q64 })), "0x");
  const share = decoded(checkLimits(tier1, fits({ swapX64: 10n * Q64 + 1n })));
  assert.equal(share.errorName, "TierShareExceeded");
  assert.deepEqual(share.args, [1001n, 1000n]);
});

test("the checks run in the library's order: tier 0, cooldown, width, shift, share", () => {
  const tier1 = limitOf(1, COOLDOWNS);
  const everything = fits({ at: 1_001n, toLower: 500, toUpper: 710, swapX64: 90n * Q64 });
  assert.equal(decoded(checkLimits(limitOf(0, COOLDOWNS), everything)).errorName, "SignatureRequired");
  assert.equal(decoded(checkLimits(tier1, everything)).errorName, "CooldownActive");
  assert.equal(decoded(checkLimits(tier1, { ...everything, at: 5_000n })).errorName, "WidthChanged");
  assert.equal(decoded(checkLimits(tier1, { ...everything, at: 5_000n, toUpper: 700 })).errorName, "MoveWidthExceeded");
  assert.equal(
    decoded(checkLimits(tier1, { ...everything, at: 5_000n, toLower: 50, toUpper: 250 })).errorName,
    "TierShareExceeded",
  );
});

test("no swap always fits the share; an empty vault never does", () => {
  const tier3 = limitOf(3, COOLDOWNS);
  assert.equal(checkLimits(tier3, fits({ swapX64: 0n, vaultX64: 0n })), "0x");
  assert.equal(shareBps(1n, 0n), 2n ** 256n - 1n);
  assert.equal(decoded(checkLimits(tier3, fits({ swapX64: 1n, vaultX64: 0n }))).errorName, "TierShareExceeded");
});

test("a vault that never placed liquidity is UnknownRange before any limit", () => {
  assert.equal(decoded(vaultViolation(false, limitOf(3, COOLDOWNS), fits())).errorName, "UnknownRange");
  assert.equal(vaultViolation(true, limitOf(1, COOLDOWNS), fits()), "0x");
});

test("valuation rounds the swap up and the vault down, in token1 x 2^64", () => {
  // Price 1 (sqrt 2^96): token0 is worth the same amount of token1.
  const one = 2n ** 96n;
  assert.equal(token0ValueX64(7n, one, false), 7n * Q64);
  // Price 1.5: 3 token0 = 4.5 token1 exactly; 1 token0 = 1.5.
  const s = 97034285709124592626698884146n; // floor(sqrt(1.5) * 2^96): not exact, so the two roundings differ
  const down = token0ValueX64(3n, s, false);
  const up = token0ValueX64(3n, s, true);
  assert.equal(up - down, 1n);
  const { swapX64, vaultX64 } = vaultValuation({ amount0: 3n, amount1: 10n }, s, { zeroForOne: true, amountIn: 3n });
  assert.equal(swapX64, up);
  assert.equal(vaultX64, down + 10n * Q64);
  assert.deepEqual(inToken1(swapX64, vaultX64), { swapValue: swapX64 / Q64 + 1n, vaultValue: vaultX64 / Q64 });
  // Above sqrt price 2^128 the square is rounded first, in the same direction.
  const big = 2n ** 130n + 12345n;
  assert.ok(token0ValueX64(10n ** 18n, big, true) >= token0ValueX64(10n ** 18n, big, false));
});
