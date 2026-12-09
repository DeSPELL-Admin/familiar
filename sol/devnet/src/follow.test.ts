import assert from "node:assert/strict";
import { test } from "node:test";
import { FollowBot, type FollowSettings, settledDriftPct } from "./follow.ts";
import { type FollowPoolState, type FollowSwap, priceToSqrtPriceX64, sqrtPriceX64ToPrice } from "./pool-math.ts";
import type { ReferencePrice } from "./reference.ts";

const Q64 = 2 ** 64;
const settings: FollowSettings = {
  pool: "Pool111",
  deadbandPct: 0.15,
  maxReferenceAgeMs: 180_000,
  referenceRefreshMs: 30_000,
  maxInputA: 10n * 10n ** 9n,
  maxInputB: 1_000n * 10n ** 6n,
};

/** A one-range pool that applies swaps like the Whirlpool program, and a clock and reference we control. */
function harness(startPrice: number, referencePrice: number, extra: Partial<FollowSettings> = {}) {
  let clock = Date.parse("2026-12-08T10:00:00Z");
  let state: FollowPoolState = {
    sqrtPriceX64: priceToSqrtPriceX64(startPrice, 9, 6),
    liquidity: 10n ** 11n,
    feeRate: 2000,
    decimalsA: 9,
    decimalsB: 6,
  };
  const reference = { price: referencePrice, updatedAtMs: clock - 20_000 };
  let fetches = 0;
  let failFetch = false;
  const swaps: FollowSwap[] = [];
  const bot = new FollowBot(
    { ...settings, ...extra },
    {
      readPool: async () => state,
      fetchReference: async (): Promise<ReferencePrice> => {
        fetches++;
        if (failFetch) throw new Error("HTTP 429");
        return { ...reference, fetchedAtMs: clock, source: "coingecko" };
      },
      executeSwap: async (swap) => {
        swaps.push(swap);
        const L = Number(state.liquidity);
        const s0 = Number(state.sqrtPriceX64) / Q64;
        const net = Number(swap.amount) * (1 - state.feeRate / 1_000_000);
        const s1 = swap.input === "b" ? s0 + net / L : 1 / (1 / s0 + net / L);
        state = { ...state, sqrtPriceX64: BigInt(Math.round(s1 * Q64)) };
        return `sig${swaps.length}`;
      },
      now: () => clock,
    },
  );
  return {
    bot,
    swaps,
    reference,
    advance: (ms: number) => {
      clock += ms;
    },
    setFailFetch: (fail: boolean) => {
      failFetch = fail;
    },
    fetches: () => fetches,
    price: () => sqrtPriceX64ToPrice(state.sqrtPriceX64, 9, 6),
  };
}

test("holds when the pool is within the deadband", async () => {
  const h = harness(100.05, 100);
  const record = await h.bot.tick();
  assert.equal(record.action, "hold");
  assert.equal(h.swaps.length, 0);
  assert.equal(record.driftBeforePct, 0.05);
  assert.equal(record.referenceAgeSec, 20);
});

test("swaps a lagging pool back onto the reference and records both prices and the transaction", async () => {
  const h = harness(102.6, 100);
  const record = await h.bot.tick();
  assert.equal(record.action, "swap");
  assert.equal(record.swap?.input, "SOL");
  assert.equal(record.swap?.signature, "sig1");
  assert.equal(record.swap?.capped, false);
  assert.equal(record.driftBeforePct, 2.6);
  assert.ok(Math.abs(settledDriftPct(record) ?? 99) < 0.01);
  assert.ok(Math.abs(h.price() - 100) < 0.01);
});

test("follows the reference as it moves, staying within 0.5% after every tick", async () => {
  const h = harness(100, 100);
  for (let i = 0; i < 60; i++) {
    h.reference.price = 100 * (1 + 0.004 * Math.sin(i / 3) + i * 0.0005);
    h.reference.updatedAtMs += 30_000;
    h.advance(30_000);
    const record = await h.bot.tick();
    assert.ok(Math.abs(settledDriftPct(record) ?? 99) <= 0.5, `tick ${i}: ${JSON.stringify(record)}`);
  }
});

test("reuses the cached reference until the refresh time", async () => {
  const h = harness(100, 100);
  await h.bot.tick();
  h.advance(10_000);
  await h.bot.tick();
  assert.equal(h.fetches(), 1);
  h.advance(25_000);
  await h.bot.tick();
  assert.equal(h.fetches(), 2);
});

test("does not swap toward a stale reference, and says why", async () => {
  const h = harness(103, 100);
  await h.bot.tick(); // swaps back to 100
  h.setFailFetch(true);
  h.advance(200_000);
  const record = await h.bot.tick();
  assert.equal(record.action, "stale-reference");
  assert.match(record.error ?? "", /HTTP 429/);
  assert.equal(h.swaps.length, 1);
});

test("a failed swap is an error record, not a crash", async () => {
  const h = harness(103, 100);
  const bot = new FollowBot(settings, {
    readPool: async () => ({
      sqrtPriceX64: priceToSqrtPriceX64(103, 9, 6),
      liquidity: 10n ** 12n,
      feeRate: 2000,
      decimalsA: 9,
      decimalsB: 6,
    }),
    fetchReference: async () => ({ price: 100, updatedAtMs: Date.now(), fetchedAtMs: Date.now(), source: "coingecko" }),
    executeSwap: async () => {
      throw new Error("blockhash not found");
    },
    now: Date.now,
  });
  const record = await bot.tick();
  assert.equal(record.action, "error");
  assert.match(record.error ?? "", /blockhash not found/);
  assert.equal(h.swaps.length, 0);
});

test("a failed reference fetch waits the refresh time before trying again", async () => {
  const h = harness(100, 100);
  await h.bot.tick();
  h.setFailFetch(true);
  h.advance(30_000);
  await h.bot.tick(); // due: tries and fails
  h.advance(10_000);
  await h.bot.tick(); // not due yet
  h.advance(10_000);
  await h.bot.tick();
  assert.equal(h.fetches(), 2);
  h.advance(10_000);
  await h.bot.tick(); // 30 s after the failed try
  assert.equal(h.fetches(), 3);
});

test("a swap that landed stays a swap when the read after it fails", async () => {
  let reads = 0;
  const bot = new FollowBot(settings, {
    readPool: async () => {
      reads++;
      if (reads > 1) throw new Error("RPC timeout");
      return {
        sqrtPriceX64: priceToSqrtPriceX64(103, 9, 6),
        liquidity: 10n ** 11n,
        feeRate: 2000,
        decimalsA: 9,
        decimalsB: 6,
      };
    },
    fetchReference: async () => ({ price: 100, updatedAtMs: Date.now(), fetchedAtMs: Date.now(), source: "coingecko" }),
    executeSwap: async () => "sigLanded",
    now: Date.now,
  });
  const record = await bot.tick();
  assert.equal(record.action, "swap");
  assert.equal(record.swap?.signature, "sigLanded");
  assert.equal(record.poolPriceAfter, undefined);
  assert.match(record.error ?? "", /read pool after swap: RPC timeout/);
});

test("a dry run plans the swap but never sends it", async () => {
  const state: FollowPoolState = {
    sqrtPriceX64: priceToSqrtPriceX64(102.6, 9, 6),
    liquidity: 10n ** 11n,
    feeRate: 2000,
    decimalsA: 9,
    decimalsB: 6,
  };
  const now = Date.parse("2026-12-08T10:00:00Z");
  let sent = 0;
  const bot = new FollowBot(
    { ...settings, dryRun: true },
    {
      readPool: async () => state,
      fetchReference: async () => ({ price: 100, updatedAtMs: now - 20_000, fetchedAtMs: now, source: "coingecko" }),
      executeSwap: async () => {
        sent++;
        return "sig";
      },
      now: () => now,
    },
  );
  const record = await bot.tick();
  assert.equal(record.action, "dry-run");
  assert.equal(sent, 0);
  assert.equal(record.swap?.input, "SOL");
  assert.equal(record.swap?.signature, "");
  assert.ok((record.swap?.amount ?? 0) > 0);
  assert.equal(record.poolPriceAfter, undefined);
});

test("a JUP pool's swap is logged with its own symbol", async () => {
  const h = harness(102.6, 100, { symbolA: "JUP" });
  const record = await h.bot.tick();
  assert.equal(record.action, "swap");
  assert.equal(record.swap?.input, "JUP");
});
