import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeFunctionData } from "viem";
import {
  baseIsToken0,
  createVaultCall,
  DEPLOYMENTS,
  edgeTick,
  FACTORY_ABI,
  poolKey,
  quotePerBase,
  rangeAtTicks,
  rangeTicks,
  tickRangePrices,
  toUnits,
} from "./onchain.ts";

const record = (chainId: number) =>
  JSON.parse(readFileSync(new URL(`../../contracts/deployments/${chainId}.json`, import.meta.url), "utf8")) as Record<
    string,
    string | number
  >;

test("the pool addresses match contracts/deployments", () => {
  for (const d of Object.values(DEPLOYMENTS)) {
    const r = record(d.chainId);
    for (const key of ["factory", "hook", "poolId", "baseToken", "quoteToken", "fee", "tickSpacing"] as const) {
      assert.equal(String(d[key]).toLowerCase(), String(r[key]).toLowerCase(), `${d.chain} ${key}`);
    }
  }
});

test("token order: tETH sorts before tUSD on Unichain, tUSD before tHBAR on Hedera", () => {
  assert.equal(baseIsToken0(DEPLOYMENTS["eth-usdc"]), true);
  assert.equal(baseIsToken0(DEPLOYMENTS["hbar-usdc"]), false);
  const k = poolKey(DEPLOYMENTS["hbar-usdc"]);
  assert.equal(k.currency0, DEPLOYMENTS["hbar-usdc"].quoteToken);
  assert.ok(BigInt(k.currency0) < BigInt(k.currency1));
});

test("range ticks: outward to the spacing, and flipped where the base token is currency1", () => {
  const eth = DEPLOYMENTS["eth-usdc"];
  const t = rangeTicks(eth, { lo: 1900, hi: 2100 });
  assert.equal(t.tickLower % 10, 0);
  assert.equal(t.tickUpper % 10, 0);
  assert.ok(1.0001 ** t.tickLower <= 1900 && 1.0001 ** t.tickUpper >= 2100);
  assert.ok(1.0001 ** (t.tickLower + 10) > 1900 && 1.0001 ** (t.tickUpper - 10) < 2100);

  // The script's Hedera start, tick -29529 for 0.0522 USD per HBAR, is pool tick +29529 (HBAR per tUSD).
  const hbar = DEPLOYMENTS["hbar-usdc"];
  const h = rangeTicks(hbar, { lo: 0.05, hi: 0.055 });
  assert.ok(h.tickLower < 29529 && 29529 < h.tickUpper, JSON.stringify(h));
  assert.ok(1.0001 ** h.tickLower <= 1 / 0.055 && 1.0001 ** h.tickUpper >= 1 / 0.05);
  const r = record(296);
  assert.ok(h.tickLower > Number(r.backgroundTickLower) && h.tickUpper < Number(r.backgroundTickUpper));
  assert.ok(Math.abs(quotePerBase(hbar, 1 / 0.0522) - 0.0522) < 1e-12);
});

test("a tick's own price lands on that tick, either way round", () => {
  for (const baseIsToken0 of [true, false]) {
    const grid = { baseIsToken0, baseDecimals: 8, quoteDecimals: 6, tickSpacing: 10 };
    for (let lower = -60000; lower < 60000; lower += 1230) {
      const t = { tickLower: lower, tickUpper: lower + 720 };
      // The server's way: the price from the tick, read back as quote per base.
      const p = (tick: number) => (baseIsToken0 ? 1.0001 ** tick * 100 : 100 / 1.0001 ** tick);
      const range = baseIsToken0
        ? { lo: p(t.tickLower), hi: p(t.tickUpper) }
        : { lo: p(t.tickUpper), hi: p(t.tickLower) };
      assert.deepEqual(rangeTicks(grid, range), t);
      assert.deepEqual(rangeTicks(grid, tickRangePrices(grid, t)), t, "and tickRangePrices is that way back");
    }
  }
});

test("one edge's tick is the tick rangeTicks gives that edge, either way round", () => {
  for (const baseIsToken0 of [true, false]) {
    const grid = { baseIsToken0, baseDecimals: 8, quoteDecimals: 6, tickSpacing: 10 };
    // The min price is the lower tick when the base is currency0, the upper one when it is currency1.
    const of = (t: { tickLower: number; tickUpper: number }, side: "lo" | "hi") =>
      (side === "lo") === baseIsToken0 ? t.tickLower : t.tickUpper;
    for (let lo = 0.21; lo < 0.33; lo += 0.00137) {
      // A price between ticks, and one that is a tick's own (read back from the server).
      for (const range of [
        { lo, hi: lo * 1.07 },
        { lo: 100 / 1.0001 ** 58420, hi: lo * 3 },
      ]) {
        const t = rangeTicks(grid, range);
        assert.equal(edgeTick(grid, range.lo, "lo"), of(t, "lo"), `${baseIsToken0} lo ${range.lo}`);
        assert.equal(edgeTick(grid, range.hi, "hi"), of(t, "hi"), `${baseIsToken0} hi ${range.hi}`);
      }
    }
  }
});

test("range ticks from a vault's own pool: the same prices in a pool whose tokens sort the other way", () => {
  const eth = DEPLOYMENTS["eth-usdc"];
  const range = { lo: 1900, hi: 2100 };
  const grid = { baseIsToken0: true, baseDecimals: 18, quoteDecimals: 18, tickSpacing: 10 };
  assert.deepEqual(rangeTicks(grid, range), rangeTicks(eth, range), "the deploy record's own order");
  // A local chain's tETH sorting after tUSD: the price runs the other way, so the ticks mirror.
  const flipped = rangeTicks({ ...grid, baseIsToken0: false }, range);
  assert.ok(flipped.tickLower < 0 && flipped.tickUpper < 0, JSON.stringify(flipped));
  assert.ok(1.0001 ** flipped.tickLower <= 1 / 2100 && 1.0001 ** flipped.tickUpper >= 1 / 1900);
  assert.equal(rangeTicks({ ...grid, tickSpacing: 60 }, range).tickLower % 60, 0);
});

test("a range read back from its ticks covers the range the ticks were made for, on both pool orders", () => {
  for (const [id, range] of [
    ["eth-usdc", { lo: 1900, hi: 2100 }],
    ["hbar-usdc", { lo: 0.05, hi: 0.055 }],
  ] as const) {
    const d = DEPLOYMENTS[id];
    const [lo, hi] = rangeAtTicks(d, rangeTicks(d, range));
    assert.ok(lo <= range.lo && lo > range.lo * 0.998, `${id} lower ${lo}`);
    assert.ok(hi >= range.hi && hi < range.hi * 1.002, `${id} upper ${hi}`);
  }
});

test("createVault: amounts go in pool order and the preset is the tier ceiling", () => {
  const hbar = DEPLOYMENTS["hbar-usdc"];
  const call = createVaultCall(hbar, {
    range: { lo: 0.05, hi: 0.055 },
    amounts: [1000, 52.5],
    agent: "0x00000000000000000000000000000000000000aa",
    tierCeiling: 2,
  });
  assert.equal(call.to, hbar.factory);
  const { functionName, args } = decodeFunctionData({ abi: FACTORY_ABI, data: call.data });
  assert.equal(functionName, "createVault");
  const [, lower, upper, agent, ceiling, amount0, amount1] = args as readonly [
    unknown,
    number,
    number,
    string,
    number,
    bigint,
    bigint,
  ];
  assert.deepEqual([lower, upper], Object.values(rangeTicks(hbar, { lo: 0.05, hi: 0.055 })));
  assert.equal(agent.toLowerCase(), "0x00000000000000000000000000000000000000aa");
  assert.equal(ceiling, 2);
  assert.equal(amount0, 52_500000000000000000n, "tUSD is currency0 on Hedera");
  assert.equal(amount1, 1000_000000000000000000n);
});

test("screen amounts become token units without going negative", () => {
  assert.equal(toUnits(0.25, 18), 250000000000000000n);
  assert.equal(toUnits(0, 18), 0n);
  assert.equal(toUnits(-1, 18), 0n);
  assert.equal(toUnits(Number.NaN, 18), 0n);
  assert.equal(toUnits(1987.4, 6), 1987400000n);
  // toFixed writes 1e21 and up with an exponent: still units, not a throw from parseUnits.
  assert.equal(toUnits(1e21, 18), 10n ** 39n);
  assert.equal(toUnits(2 ** 80, 6), 2n ** 80n * 10n ** 6n);
});
