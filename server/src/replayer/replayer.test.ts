import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  type Hex,
  parseTransaction,
  toFunctionSelector,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { inSenderLane } from "../sender-lane.ts";
import { ReplayClock, realizedVolatility, WEEK_MINUTES } from "./clock.ts";
import { PoolDriver, type PoolState, planSwap, type SwapPlan } from "./driver.ts";
import { CHAINLINK_HBAR_USD_HEDERA_TESTNET, ChainlinkFeed, type FeedPrice, type LiveFeed } from "./feeds.ts";
import { type Follower, HistoryFollower, LiveFeedFollower } from "./followers.ts";
import { loadReplayerSettings, loadReplayerSettingsOrOff, RECORD_PATH, Replayer, resolvePool } from "./index.ts";
import {
  MAX_SQRT_PRICE,
  MIN_SQRT_PRICE,
  poolToReferencePrice,
  priceToSqrtPriceX96,
  priceToTick,
  referenceToPoolPrice,
  sqrtPriceX96ToPrice,
  usableTick,
} from "./pool-math.ts";
import { bucketByMinute, formatRecord, loadRecord, type PriceRecord, parseRecord } from "./record.ts";
import { parseLiquidity } from "./seed-liquidity.ts";
import { BACKGROUND_SALT, decodeSlot0, poolIdOf, poolLiquiditySlot } from "./v4.ts";

const ZERO = "0x0000000000000000000000000000000000000000";

function syntheticRecord(minutes: number, price = (i: number) => 1000 + i): PriceRecord {
  return { startMinute: 1_700_000_040, prices: Array.from({ length: minutes }, (_, i) => price(i)), notes: [] };
}

// --- pool math -------------------------------------------------------------------------------------------------

test("PoolId matches the Unichain mainnet ETH/USDC 0.05% pool", () => {
  const id = poolIdOf({
    currency0: ZERO,
    currency1: "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
    fee: 500,
    tickSpacing: 10,
    hooks: ZERO,
  });
  assert.equal(id, "0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9");
});

test("Slot0 unpacks sqrtPriceX96 and a negative tick (values read from Unichain mainnet)", () => {
  const sqrt = 3174482157573480934494783n;
  const tick = -202509;
  const word =
    `0x${((BigInt(500) << 208n) | (BigInt(tick & 0xffffff) << 160n) | sqrt).toString(16).padStart(64, "0")}` as Hex;
  assert.deepEqual(decodeSlot0(word), { sqrtPriceX96: sqrt, tick });
  assert.ok(Math.abs(sqrtPriceX96ToPrice(sqrt, 18, 6) - 1605.4124) < 0.001);
  assert.equal(priceToTick(sqrtPriceX96ToPrice(sqrt, 18, 6), 18, 6), tick);
});

test("price -> sqrtPriceX96 -> price round-trips across decimals and magnitudes", () => {
  for (const [price, d0, d1] of [
    [1605.41, 18, 6],
    [0.0805, 8, 6],
    [12.5, 18, 18],
    [1 / 1605.41, 6, 18],
  ] as const) {
    const back = sqrtPriceX96ToPrice(priceToSqrtPriceX96(price, d0, d1), d0, d1);
    assert.ok(Math.abs(back / price - 1) < 1e-9, `${price} came back as ${back}`);
  }
});

test("sqrt prices are clamped to the v4 limits", () => {
  assert.equal(priceToSqrtPriceX96(1e-45, 18, 18), MIN_SQRT_PRICE);
  assert.equal(priceToSqrtPriceX96(1e40, 18, 18), MAX_SQRT_PRICE - 1n);
  assert.throws(() => priceToSqrtPriceX96(0, 18, 18), RangeError);
});

test("usable ticks round down to the spacing", () => {
  assert.equal(usableTick(-202509, 10), -202510);
  assert.equal(usableTick(105, 60), 60);
  assert.equal(usableTick(-887272, 60), -887220);
});

test("reference and pool prices flip when the base asset is currency1", () => {
  assert.equal(referenceToPoolPrice(2000, "currency0"), 2000);
  assert.equal(referenceToPoolPrice(2000, "currency1"), 1 / 2000);
  assert.equal(poolToReferencePrice(1 / 2000, "currency1"), 2000);
});

// --- swap planning ---------------------------------------------------------------------------------------------

const caps = { currency0: 10n ** 24n, currency1: 10n ** 12n };

test("a higher target sells currency1 with the target as the price limit", () => {
  const current = priceToSqrtPriceX96(1600, 18, 6);
  const target = priceToSqrtPriceX96(1610, 18, 6);
  const plan = planSwap(current, target, 0.0005, caps);
  assert.deepEqual(plan, { zeroForOne: false, amountSpecified: -caps.currency1, sqrtPriceLimitX96: target });
});

test("a lower target sells currency0", () => {
  const current = priceToSqrtPriceX96(1600, 18, 6);
  const target = priceToSqrtPriceX96(1590, 18, 6);
  const plan = planSwap(current, target, 0.0005, caps) as SwapPlan;
  assert.equal(plan.zeroForOne, true);
  assert.equal(plan.amountSpecified, -caps.currency0);
  assert.equal(plan.sqrtPriceLimitX96, target);
});

test("no swap inside the deadband", () => {
  const current = priceToSqrtPriceX96(1600, 18, 6);
  assert.equal(planSwap(current, priceToSqrtPriceX96(1600.5, 18, 6), 0.0005, caps), null);
  assert.notEqual(planSwap(current, priceToSqrtPriceX96(1601.5, 18, 6), 0.0005, caps), null);
});

// --- record and clock ------------------------------------------------------------------------------------------

test("records round-trip through CSV and reject gaps", () => {
  const record = { startMinute: 1_700_000_040, prices: [1601.23456, 1602.5, 1603], notes: ["test"] };
  const text = formatRecord(record);
  assert.match(text, /^# test\nminute,price\n1700000040,1601.23\n/);
  assert.deepEqual(parseRecord(text).prices, [1601.23, 1602.5, 1603]);
  assert.throws(() => parseRecord("minute,price\n60,1\n180,2\n"), /breaks the one-row-per-minute/);
});

test("trades bucket into per-minute closes with forward fill", () => {
  const trades = [
    { timestamp: 125, price: 2 },
    { timestamp: 61, price: 1 },
    { timestamp: 299, price: 4 },
  ];
  // minutes 60, 120, 180, 240: first trade price before any trade, last trade wins, gaps repeat.
  assert.deepEqual(bucketByMinute(trades, 0, 240), [1, 1, 2, 2, 4]);
});

test("demo speed: 1 recorded minute every 2 seconds, a 7-day replay takes 5.6 hours", () => {
  const clock = new ReplayClock({ record: syntheticRecord(2 * WEEK_MINUTES), startedAtMs: 0 });
  assert.equal(clock.lookbackMinutes, WEEK_MINUTES);
  assert.equal(clock.passDurationMs, 5.6 * 3600 * 1000);
  assert.equal(clock.indexAt(0), WEEK_MINUTES);
  assert.equal(clock.indexAt(1999), WEEK_MINUTES);
  assert.equal(clock.indexAt(2000), WEEK_MINUTES + 1);
  assert.equal(clock.indexAt(60_000), WEEK_MINUTES + 30);
  // After a full pass it loops to the start of the replayed week, not into the look-back.
  assert.equal(clock.indexAt(clock.passDurationMs), WEEK_MINUTES);
  assert.equal(clock.passAt(clock.passDurationMs + 1), 1);
});

test("history always holds the full window, reaching into the look-back at the start", () => {
  const clock = new ReplayClock({ record: syntheticRecord(2 * WEEK_MINUTES), startedAtMs: 0 });
  const week = clock.historyAt(0, WEEK_MINUTES);
  assert.equal(week.length, WEEK_MINUTES);
  assert.equal(week.at(-1)?.index, WEEK_MINUTES);
  assert.equal(week[0]?.index, 1);
  assert.equal(week.at(-1)?.sourceMinute, 1_700_000_040 + WEEK_MINUTES * 60);
});

test("realized volatility sums squared log returns", () => {
  assert.equal(realizedVolatility([100, 100, 100]), 0);
  const v = realizedVolatility([100, 101, 100]);
  assert.ok(Math.abs(v - Math.sqrt(Math.log(1.01) ** 2 + Math.log(100 / 101) ** 2)) < 1e-12);
});

test("the committed Unichain record covers 14 days of minutes from mainnet", () => {
  const record = loadRecord(RECORD_PATH);
  assert.ok(record.prices.length >= 2 * WEEK_MINUTES - 60, `only ${record.prices.length} minutes`);
  assert.ok(
    record.notes.some((note) => note.includes("0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9")),
  );
  for (const price of record.prices) assert.ok(price > 100 && price < 100_000);
});

// --- Chainlink feed and the live follower ---------------------------------------------------------------------

const NOW_S = 1_796_320_000;
/** The shared rule's limit for Chainlink (heartbeat 86 400 s + 1 h). */
const LIMIT_S = 90_000;

interface DriverCall {
  kind: string;
  detail?: unknown;
}

function fakeDriver(calls: DriverCall[], poolReference: number) {
  const state: PoolState = {
    sqrtPriceX96: 1n,
    tick: 0,
    liquidity: 1n,
    poolPrice: poolReference,
    referencePrice: poolReference,
  };
  return {
    pool: { chain: "hedera-testnet" as const },
    async prepare(reference: number) {
      calls.push({ kind: "prepare", detail: reference });
      const plan = Math.abs(reference / state.referencePrice - 1) < 0.002 ? null : ({} as SwapPlan);
      return { before: { ...state }, plan };
    },
    async read() {
      return { ...state };
    },
    async refillIfThin(): Promise<{ before: bigint; txHash: Hex } | undefined> {
      return undefined;
    },
    async swap(_plan: SwapPlan, beforeWrite?: () => void) {
      calls.push({ kind: "swap" });
      beforeWrite?.();
      state.referencePrice = 0.0495;
      return "0xswap" as Hex;
    },
    async stepTowards(reference: number) {
      calls.push({ kind: "stepTowards", detail: reference });
      return {
        action: "swap" as const,
        before: { ...state },
        after: { ...state, referencePrice: reference },
        txHash: "0xswap" as Hex,
        target: reference,
      };
    },
  };
}

function fakeFeed(read: () => Promise<FeedPrice>): LiveFeed {
  return { label: "Chainlink HBAR/USD", source: "chainlink", latest: read };
}

function liveFollower(
  calls: DriverCall[],
  logs: string[],
  read: () => Promise<FeedPrice>,
  now: () => number = () => NOW_S * 1000,
  driverOverrides: Record<string, unknown> = {},
): Follower {
  return new LiveFeedFollower({
    // biome-ignore lint/suspicious/noExplicitAny: a structural fake for the driver.
    driver: { ...fakeDriver(calls, 0.07), ...driverOverrides } as any,
    feed: fakeFeed(read),
    log: (message) => logs.push(message),
    now,
  });
}

test("Hedera: each step swaps toward the Chainlink price, and the status says where it came from", async () => {
  const calls: DriverCall[] = [];
  const logs: string[] = [];
  const follower = liveFollower(calls, logs, async () => ({ price: 0.0495, updatedAt: NOW_S - 600 }));
  await follower.step();
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["prepare", "swap"],
  );
  assert.equal(follower.status.state, "following");
  assert.deepEqual(follower.status.reference, {
    source: "chainlink",
    price: 0.0495,
    at: new Date((NOW_S - 600) * 1000).toISOString(),
  });
  assert.equal(follower.status.lastSwapTx, "0xswap");
  assert.match(logs.at(-1) ?? "", /^Chainlink HBAR\/USD 0\.0495\d* \(updated 600 s ago\) pool .* swap tx 0xswap$/);
});

test("Hedera: a Chainlink price past the heartbeat limit pauses swapping with the reason, then resumes when fresh", async () => {
  const calls: DriverCall[] = [];
  const logs: string[] = [];
  let updatedAt = NOW_S - LIMIT_S - 1;
  let nowS = NOW_S;
  const follower = liveFollower(
    calls,
    logs,
    async () => ({ price: 0.0495, updatedAt }),
    () => nowS * 1000,
  );
  await follower.step();
  nowS += 10; // the age in the reason grows every step; the pause is still one log line
  await follower.step();
  assert.equal(calls.length, 0, "no swap while stale");
  assert.equal(follower.status.state, "paused");
  assert.equal(follower.status.reason, "The Chainlink price is 90011 s old (limit 90000 s)");
  assert.deepEqual(logs, ["paused, not swapping: The Chainlink price is 90001 s old (limit 90000 s)"]);
  updatedAt = nowS - 86_400;
  await follower.step();
  assert.equal(follower.status.state, "following", "a day-old round is normal for a quiet market");
  assert.match(logs[1] ?? "", /resumed following/);
  assert.ok(calls.some((call) => call.kind === "swap"));
});

test("Hedera: a feed that cannot be read, or is timed ahead of our clock, pauses swapping with the reason", async () => {
  const calls: DriverCall[] = [];
  const logs: string[] = [];
  const unreadable = liveFollower(calls, logs, async () => {
    throw new Error("could not read the Chainlink HBAR/USD feed: HTTP request failed");
  });
  await unreadable.step();
  assert.equal(unreadable.status.state, "paused");
  assert.equal(unreadable.status.reason, "could not read the Chainlink HBAR/USD feed: HTTP request failed");
  const ahead = liveFollower(calls, logs, async () => ({ price: 0.0495, updatedAt: NOW_S + 6 }));
  await ahead.step();
  assert.equal(ahead.status.state, "paused");
  assert.match(ahead.status.reason ?? "", /^The Chainlink price is timed 6 s ahead of our clock/);
  assert.equal(calls.length, 0);
});

test("Hedera: after a failed read or a round with an impossible time, no old price is left as the reference", async () => {
  const calls: DriverCall[] = [];
  const logs: string[] = [];
  let read: () => Promise<FeedPrice> = async () => ({ price: 0.0495, updatedAt: NOW_S - 600 });
  const follower = liveFollower(calls, logs, () => read());
  const reference = () => follower.status.reference; // read fresh each time (assert.equal narrows the field)
  await follower.step();
  assert.equal(reference()?.price, 0.0495);

  read = async () => {
    throw new Error("could not read the Chainlink HBAR/USD feed: answer is 0");
  };
  await follower.step();
  assert.equal(follower.status.state, "paused");
  assert.equal(follower.status.reference, undefined, "the collector must not serve the last good price");

  await follower.step(); // the same failure again: still paused, still no reference
  assert.equal(reference(), undefined);
  read = async () => ({ price: 0.0496, updatedAt: NOW_S - 600 });
  await follower.step();
  assert.equal(follower.status.state, "following");
  assert.equal(reference()?.price, 0.0496);

  read = async () => ({ price: 0.0497, updatedAt: 1e20 }); // past the Date range: toISOString would throw
  const swaps = calls.filter((call) => call.kind === "swap").length;
  await follower.step();
  assert.equal(follower.status.state, "paused");
  assert.equal(follower.status.reason, "The Chainlink price has no usable time");
  assert.equal(follower.status.reference, undefined);
  assert.equal(calls.filter((call) => call.kind === "swap").length, swaps, "no swap on it");
});

test("Hedera: a price that stops counting while the pool is read is not traded", async () => {
  const calls: DriverCall[] = [];
  let nowS = NOW_S;
  const base = fakeDriver(calls, 0.07);
  const follower = liveFollower(
    calls,
    [],
    async () => ({ price: 0.0495, updatedAt: NOW_S - LIMIT_S + 1 }),
    () => nowS * 1000,
    {
      async prepare(reference: number) {
        const result = await base.prepare(reference);
        nowS += 5; // reading the pool took long enough for the round to pass the limit
        return result;
      },
    },
  );
  await follower.step();
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["prepare"],
  );
  assert.equal(follower.status.state, "paused");
  assert.equal(follower.status.reason, "The Chainlink price is 90004 s old (limit 90000 s), checked before swapping");
});

test("Hedera: a swap that would revert pauses with the reason", async () => {
  const calls: DriverCall[] = [];
  const follower = liveFollower(calls, [], async () => ({ price: 0.0495, updatedAt: NOW_S - 10 }), undefined, {
    async swap() {
      throw new Error("PriceLimitAlreadyExceeded");
    },
  });
  await follower.step();
  assert.equal(follower.status.state, "paused");
  assert.match(follower.status.reason ?? "", /^swap failed: PriceLimitAlreadyExceeded/);
});

test("Unichain: each step targets the recorded minute playing now", async () => {
  const calls: DriverCall[] = [];
  const clock = new ReplayClock({ record: syntheticRecord(200), startedAtMs: 0 });
  const follower = new HistoryFollower({
    // biome-ignore lint/suspicious/noExplicitAny: a structural fake for the driver.
    driver: { ...fakeDriver(calls, 1000), pool: { chain: "unichain-sepolia" } } as any,
    clock,
    log: () => {},
    now: () => 4000,
  });
  await follower.step();
  assert.deepEqual(calls[0], { kind: "stepTowards", detail: 1000 + 100 + 2 });
  assert.equal(follower.status.reference?.source, "mainnet-replay");
  assert.equal(follower.status.replay?.minute, 102);
  assert.equal(follower.status.poolPrice, 1102);
});

// --- settings --------------------------------------------------------------------------------------------------

const POOL_JSON = JSON.stringify({
  currency0: "0x1111111111111111111111111111111111111111",
  currency1: "0x2222222222222222222222222222222222222222",
  fee: 3000,
  tickSpacing: 60,
  hooks: ZERO,
  decimals0: 18,
  decimals1: 6,
  base: "currency0",
  poolManager: "0x00b036b58a818b1bc34d502d3fe730db729e62ac",
  swapRouter: "0x9140a78c1a137c7ff1c151ec8231272af78a99a4",
  liquidityRouter: "0x5fa728c0a5cfd51bee4b060773f50554c0c8a7ab",
});

test("settings: off by default, empty values count as unset", () => {
  const settings = loadReplayerSettings(
    { REPLAYER_ENABLED: "", UNICHAIN_REPLAY_POOL: "", HEDERA_CHAINLINK_FEED: "" },
    5,
  );
  assert.equal(settings.enabled, false);
  assert.equal(settings.unichain, undefined);
  assert.equal(settings.hederaFeed, CHAINLINK_HBAR_USD_HEDERA_TESTNET);
  assert.equal(settings.speed, 30);
  assert.equal(settings.startedAtMs, 5);
  assert.equal(settings.unichainIntervalMs, 2000);
});

test("settings: explicit pool JSON is validated", () => {
  const settings = loadReplayerSettings({ UNICHAIN_REPLAY_POOL: POOL_JSON, REPLAY_STARTED_AT: "2026-12-04T00:00:00Z" });
  assert.equal(settings.unichain?.spec.key.fee, 3000);
  assert.equal(settings.unichain?.spec.base, "currency0");
  assert.equal(settings.startedAtMs, Date.parse("2026-12-04T00:00:00Z"));
  assert.throws(() => loadReplayerSettings({ HEDERA_REPLAY_POOL: "{" }), /not valid JSON/);
  const bad = (patch: Record<string, unknown>) =>
    loadReplayerSettings({ HEDERA_REPLAY_POOL: JSON.stringify({ ...JSON.parse(POOL_JSON), ...patch }) });
  assert.throws(() => bad({ base: "eth" }), /base must be/);
  assert.throws(() => bad({ maxInput0: "-5" }), /maxInput0 must be a positive integer/);
  assert.throws(() => bad({ maxInput1: "0" }), /maxInput1 must be a positive integer/);
  assert.throws(() => bad({ maxInput0: (2n ** 127n).toString() }), /at most 2\^127 - 1/);
  assert.equal(bad({ maxInput0: (2n ** 127n - 1n).toString() }).hedera?.spec.maxInput0, 2n ** 127n - 1n);
  assert.throws(
    () =>
      bad({
        currency0: "0x2222222222222222222222222222222222222222",
        currency1: "0x1111111111111111111111111111111111111111",
      }),
    /must sort below/,
  );
});

test("settings: the DES-818 deploy record is accepted as is", () => {
  const baseToken = "0x9999999999999999999999999999999999999999";
  const quoteToken = "0x1111111111111111111111111111111111111111";
  const hook = "0x0000000000000000000000000000000000000880";
  const key = { currency0: quoteToken, currency1: baseToken, fee: 3000, tickSpacing: 10, hooks: hook } as const;
  const record = {
    chainId: 296,
    owner: "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee",
    poolManager: "0x3333333333333333333333333333333333333333",
    modifyLiquidityRouter: "0x5555555555555555555555555555555555555555",
    swapRouter: "0x4444444444444444444444444444444444444444",
    baseToken,
    quoteToken,
    hook,
    fee: 3000,
    tickSpacing: 10,
    backgroundTickLower: -6930,
    backgroundTickUpper: 4050,
    poolId: poolIdOf(key),
  };
  const spec = loadReplayerSettings({ HEDERA_REPLAY_POOL: JSON.stringify(record) }).hedera?.spec;
  assert.deepEqual(spec?.key, key);
  assert.equal(spec?.base, "currency1", "base token sorts above the quote token here");
  assert.equal(spec?.liquidityRouter, record.modifyLiquidityRouter);
  assert.equal(spec?.decimals0, undefined, "decimals are read from the chain");
  assert.throws(
    () => loadReplayerSettings({ HEDERA_REPLAY_POOL: JSON.stringify({ ...record, poolId: `0x${"ab".repeat(32)}` }) }),
    /does not match the pool key/,
  );
});

test("settings: a malformed key turns the replayer off instead of crashing", () => {
  const settings = loadReplayerSettingsOrOff({ REPLAYER_ENABLED: "true", REPLAYER_PRIVATE_KEY: "0x1234" }, 0);
  assert.match(settings.error ?? "", /32 bytes/);
  const zero = loadReplayerSettingsOrOff({ REPLAYER_ENABLED: "true", REPLAYER_PRIVATE_KEY: `0x${"0".repeat(64)}` }, 0);
  assert.match(zero.error ?? "", /not a valid secp256k1 private key/);
  assert.doesNotMatch(zero.error ?? "", /0{64}/);
  const replayer = new Replayer(zero, syntheticRecord(2 * WEEK_MINUTES));
  replayer.start();
  assert.equal(replayer.status()[0]?.state, "off");
});

test("pool decimals come from the chain and caps default to a million tokens", async () => {
  const spec = loadReplayerSettings({
    UNICHAIN_REPLAY_POOL: JSON.stringify({
      ...JSON.parse(POOL_JSON),
      decimals0: undefined,
      decimals1: undefined,
      maxInput1: "777",
    }),
  }).unichain?.spec;
  assert.ok(spec);
  const asked: string[] = [];
  const publicClient = {
    readContract: async ({ address }: { address: string }) => {
      asked.push(address);
      return address.startsWith("0x1") ? 18 : 8;
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: only readContract(decimals) is used.
  const { pool, maxInput } = await resolvePool(publicClient as any, spec);
  assert.equal(asked.length, 2);
  assert.equal(pool.decimals0, 18);
  assert.equal(pool.decimals1, 8);
  assert.equal(maxInput.currency0, 10n ** 24n);
  assert.equal(maxInput.currency1, 777n);
});

test("seed liquidity amounts parse exactly", () => {
  assert.equal(parseLiquidity("5e17"), 500000000000000000n);
  assert.equal(parseLiquidity("123456789012345678901"), 123456789012345678901n);
  assert.throws(() => parseLiquidity("-5"), /positive integer/);
  assert.throws(() => parseLiquidity("1.5e3"), /positive integer/);
  assert.throws(() => parseLiquidity("0"), /between 1/);
});

test("a replayer without settings reports both chains off with the reason and still serves history", () => {
  const replayer = new Replayer(loadReplayerSettings({}, 0), syntheticRecord(2 * WEEK_MINUTES));
  replayer.start();
  assert.deepEqual(
    replayer.status().map((status) => [status.chain, status.state, status.reason]),
    [
      ["unichain-sepolia", "off", "REPLAYER_ENABLED is not true"],
      ["hedera-testnet", "off", "REPLAYER_ENABLED is not true"],
    ],
  );
  const history = replayer.unichainHistory(60, 0);
  assert.equal(history.points.length, 60);
  assert.ok(history.volatility7d > 0 && history.volatility24h > 0);
});

test("settings errors turn the replayer off instead of stopping the server", async () => {
  const settings = loadReplayerSettingsOrOff(
    { REPLAYER_ENABLED: "true", HEDERA_REPLAY_POOL: "{", REPLAY_SPEED: "0" },
    0,
  );
  assert.equal(settings.enabled, false);
  assert.match(settings.error ?? "", /must be a positive number|not valid JSON/);
  const replayer = new Replayer(settings, syntheticRecord(2 * WEEK_MINUTES));
  replayer.start();
  assert.match(replayer.status()[0]?.reason ?? "", /^invalid replayer settings: /);
});

test("runEvery leaves no abort listeners behind", async () => {
  const { runEvery } = await import("./followers.ts");
  const controller = new AbortController();
  let steps = 0;
  const loop = runEvery(
    1,
    async () => {
      steps++;
      if (steps === 20) controller.abort();
    },
    controller.signal,
  );
  await loop;
  assert.equal(steps, 20);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("thin background liquidity is added again before the step, and a failed refill pauses with its reason", async () => {
  const calls: DriverCall[] = [];
  const logs: string[] = [];
  const clock = new ReplayClock({ record: syntheticRecord(200), startedAtMs: 0 });
  let refill: () => Promise<{ before: bigint; txHash: Hex } | undefined> = async () => {
    calls.push({ kind: "refill" });
    return { before: 10n, txHash: "0xrefill" as Hex };
  };
  const follower = new HistoryFollower({
    driver: {
      ...fakeDriver(calls, 1000),
      pool: { chain: "unichain-sepolia" },
      refillIfThin: () => refill(),
      // biome-ignore lint/suspicious/noExplicitAny: a structural fake for the driver.
    } as any,
    clock,
    log: (line) => logs.push(line),
    now: () => 4000,
  });
  await follower.step();
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["refill", "stepTowards"],
  );
  assert.ok(logs.some((line) => /background liquidity was 10, .*added it again, tx 0xrefill/.test(line)));
  refill = async () => {
    throw new Error("ERC20: transfer amount exceeds balance");
  };
  await follower.step();
  assert.equal(follower.status.state, "paused");
  assert.match(follower.status.reason ?? "", /^background liquidity refill failed: ERC20/);
});

test("settings: background liquidity for refill is parsed exactly", () => {
  const settings = loadReplayerSettings({
    UNICHAIN_REPLAY_POOL: POOL_JSON,
    UNICHAIN_REPLAY_BACKGROUND_LIQUIDITY: "5e17",
  });
  assert.equal(settings.unichain?.background, 500000000000000000n);
  assert.throws(
    () => loadReplayerSettings({ UNICHAIN_REPLAY_POOL: POOL_JSON, UNICHAIN_REPLAY_BACKGROUND_LIQUIDITY: "1.5" }),
    /UNICHAIN_REPLAY_BACKGROUND_LIQUIDITY must be a positive integer/,
  );
});

// --- real viem clients over a mock JSON-RPC -------------------------------------------------------------------

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}` as Hex;

/**
 * Real viem public and wallet clients whose JSON-RPC is answered here: eth_call by function selector, a legacy-fee
 * chain, and receipts that always succeed. `onEstimate` runs on every eth_estimateGas (to make it slow). `events`
 * records every RPC method in order (tests add their own marks); `chainId` is what the RPC claims to serve (296).
 */
function mockRpc(options: {
  calls: Record<string, (data: Hex) => Hex>;
  onEstimate?: (selector: Hex) => void;
  chainId?: number;
}) {
  const broadcast: Hex[] = [];
  const events: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
    events.push(method);
    const tx = (params?.[0] ?? {}) as { data?: Hex };
    switch (method) {
      case "eth_chainId":
        return `0x${(options.chainId ?? 296).toString(16)}`;
      case "eth_call": {
        const answer = options.calls[(tx.data ?? "0x").slice(0, 10)];
        if (!answer) throw new Error(`unexpected eth_call ${tx.data?.slice(0, 10)}`);
        return answer(tx.data as Hex);
      }
      case "eth_estimateGas":
        options.onEstimate?.((tx.data ?? "0x").slice(0, 10) as Hex);
        return "0x30000";
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getBlockByNumber":
        return { number: "0x10", hash: word(16n), timestamp: "0x1", transactions: [] };
      case "eth_gasPrice":
        return "0x3b9aca00";
      case "eth_sendRawTransaction": {
        const hash = word(BigInt(broadcast.length + 1));
        broadcast.push(params?.[0] as Hex);
        return hash;
      }
      case "eth_blockNumber":
        return "0x11";
      case "eth_getTransactionReceipt":
        return {
          transactionHash: params?.[0],
          blockHash: word(17n),
          blockNumber: "0x11",
          status: "0x1",
          logs: [],
          logsBloom: `0x${"0".repeat(512)}`,
          cumulativeGasUsed: "0x1",
          gasUsed: "0x1",
          effectiveGasPrice: "0x1",
          from: ZERO,
          to: ZERO,
          transactionIndex: "0x0",
          type: "0x0",
          contractAddress: null,
        };
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const chain = defineChain({
    id: 296,
    name: "mock",
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: { default: { http: ["http://mock"] } },
  });
  const transport = custom({ request }, { retryCount: 0 });
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  return {
    broadcast,
    events,
    publicClient: createPublicClient({ chain, transport, pollingInterval: 5 }),
    walletClient: createWalletClient({ chain, transport, account }),
  };
}

const selector = (signature: string) => toFunctionSelector(signature);
const SLOT0_PRICE_ONE = word(2n ** 96n); // sqrtPriceX96 for price 1, tick 0

function mockPool(chain: "hedera-testnet" | "unichain-sepolia") {
  return {
    chain,
    key: {
      currency0: ZERO,
      currency1: "0x2222222222222222222222222222222222222222",
      fee: 3000,
      tickSpacing: 60,
      hooks: ZERO,
    },
    decimals0: 8,
    decimals1: 8,
    base: "currency0",
    poolManager: "0x3333333333333333333333333333333333333333",
    swapRouter: "0x4444444444444444444444444444444444444444",
    liquidityRouter: "0x5555555555555555555555555555555555555555",
  } as const;
}

test("ChainlinkFeed scales the answer by the feed's decimals, read once, and rejects an unusable round", async () => {
  let answer = 4946674n;
  let decimalsReads = 0;
  const rpc = mockRpc({
    calls: {
      [selector("decimals()")]: () => {
        decimalsReads++;
        return word(8n);
      },
      [selector("latestRoundData()")]: () =>
        `0x${[word(47736n), word(answer), word(BigInt(NOW_S - 12)), word(BigInt(NOW_S)), word(47736n)].map((w) => w.slice(2)).join("")}` as Hex,
    },
  });
  const feed = new ChainlinkFeed({ publicClient: rpc.publicClient, address: CHAINLINK_HBAR_USD_HEDERA_TESTNET });
  const first = await feed.latest();
  assert.ok(Math.abs(first.price - 0.04946674) < 1e-12);
  assert.equal(first.updatedAt, NOW_S);
  await feed.latest();
  assert.equal(decimalsReads, 1);
  answer = 0n;
  await assert.rejects(feed.latest(), /^Error: could not read the Chainlink HBAR\/USD feed: answer is 0$/);
});

test("Hedera with real viem clients: gas estimation that pushes the price past the limit sends no swap", async () => {
  let nowS = NOW_S;
  const swapSelector = selector("swap((address,address,uint24,int24,address),(bool,int256,uint160),(bool,bool),bytes)");
  const rpc = mockRpc({
    calls: {
      [selector("extsload(bytes32)")]: () => SLOT0_PRICE_ONE,
      [selector("allowance(address,address)")]: () => word(2n ** 256n - 1n),
      [swapSelector]: () => word(0n),
    },
    onEstimate: (sel) => {
      if (sel === swapSelector) nowS += 5; // gas estimation for the swap is slow: limit - 1 s -> limit + 4 s
    },
  });
  const driver = new PoolDriver({
    pool: mockPool("hedera-testnet"),
    publicClient: rpc.publicClient,
    walletClient: rpc.walletClient,
    maxInput: { currency0: 10n ** 14n, currency1: 10n ** 14n },
    deadband: 0.002,
  });
  const follower = new LiveFeedFollower({
    driver,
    feed: fakeFeed(async () => ({ price: 1.5, updatedAt: NOW_S - LIMIT_S + 1 })),
    log: () => {},
    now: () => nowS * 1000,
  });
  await follower.step();
  assert.equal(rpc.broadcast.length, 0, "the swap was not broadcast");
  assert.equal(follower.status.state, "paused");
  assert.equal(
    follower.status.reason,
    "The Chainlink price is 90004 s old (limit 90000 s), checked before signing the swap",
  );
  assert.equal(follower.status.lastSwapTx, undefined);
});

test("PoolDriver.send: no RPC call between the price check and the broadcast; a wrong chain sends nothing", async () => {
  const swapSelector = selector("swap((address,address,uint24,int24,address),(bool,int256,uint160),(bool,bool),bytes)");
  const calls = {
    [selector("extsload(bytes32)")]: () => SLOT0_PRICE_ONE,
    [selector("allowance(address,address)")]: () => word(2n ** 256n - 1n),
    [swapSelector]: () => word(0n),
  };
  const driverOn = (rpc: ReturnType<typeof mockRpc>) =>
    new PoolDriver({
      pool: mockPool("hedera-testnet"),
      publicClient: rpc.publicClient,
      walletClient: rpc.walletClient,
      maxInput: { currency0: 10n ** 14n, currency1: 10n ** 14n },
      deadband: 0.002,
    });

  const rpc = mockRpc({ calls });
  const driver = driverOn(rpc);
  const { plan } = await driver.prepare(1.5);
  assert.ok(plan);
  rpc.events.length = 0;
  await driver.swap(plan, () => rpc.events.push("check"));
  const first = rpc.events.indexOf("check");
  assert.ok(first > 0);
  assert.deepEqual(rpc.events.slice(first, first + 3), ["check", "check", "eth_sendRawTransaction"]);
  assert.equal(parseTransaction(rpc.broadcast[0] as Hex).chainId, 296);

  const wrong = mockRpc({ calls, chainId: 1 });
  const wrongDriver = driverOn(wrong);
  const { plan: wrongPlan } = await wrongDriver.prepare(1.5);
  assert.ok(wrongPlan);
  await assert.rejects(
    wrongDriver.swap(wrongPlan),
    /the RPC serves chain 1, not 296 \(hedera-testnet\); nothing was sent/,
  );
  assert.equal(wrong.broadcast.length, 0);
});

test("PoolDriver.send shares the key's sender lane with the scorer: it waits for its send, and holds the lane to its receipt", async () => {
  const swapSelector = selector("swap((address,address,uint24,int24,address),(bool,int256,uint160),(bool,bool),bytes)");
  let next: (() => Promise<string[]>) | null = null;
  let seen: Promise<string[]> | undefined;
  const rpc = mockRpc({
    calls: {
      [selector("extsload(bytes32)")]: () => SLOT0_PRICE_ONE,
      [selector("allowance(address,address)")]: () => word(2n ** 256n - 1n),
      [swapSelector]: () => word(0n),
    },
    onEstimate: () => {
      // Preparing the swap: queue another sender on the same key (the scorer) from inside the swap's turn.
      if (next) seen = inSenderLane(296, rpc.walletClient.account.address, next);
      next = null;
    },
  });
  const driver = new PoolDriver({
    pool: mockPool("hedera-testnet"),
    publicClient: rpc.publicClient,
    walletClient: rpc.walletClient,
    maxInput: { currency0: 10n ** 14n, currency1: 10n ** 14n },
    deadband: 0.002,
  });
  const { plan } = await driver.prepare(1.5);
  assert.ok(plan);

  // The scorer is sending from the same key on the same chain (the address in another letter case): the swap
  // neither takes a nonce nor broadcasts until that send is done.
  let release = () => {};
  const scorer = inSenderLane(
    296,
    rpc.walletClient.account.address.toLowerCase(),
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  rpc.events.length = 0;
  const swap = driver.swap(plan);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(rpc.events.includes("eth_call"), "the swap was simulated while it waited");
  assert.equal(rpc.events.includes("eth_getTransactionCount"), false, "no nonce taken while the scorer sends");
  assert.equal(rpc.broadcast.length, 0);
  release();
  await scorer;
  await swap;
  assert.equal(rpc.broadcast.length, 1);

  // A send asked for while the swap is being prepared starts only after the swap's receipt.
  rpc.events.length = 0;
  next = async () => [...rpc.events];
  await driver.swap(plan);
  assert.ok(seen, "the second sender was queued while the swap was prepared");
  const atStart = await seen;
  assert.ok(atStart.includes("eth_sendRawTransaction"));
  assert.ok(atStart.includes("eth_getTransactionReceipt"), "it waited for the swap's receipt");
});

test("PoolDriver.refillIfThin: only under half, cooldown, count limit, and failures before sending do not count", async () => {
  let poolLiquidity = 600n;
  let nowMs = 0;
  let allowanceFails = 0;
  const pool = mockPool("unichain-sepolia");
  const liquiditySlot = poolLiquiditySlot(poolIdOf(pool.key)).slice(2);
  const rpc = mockRpc({
    calls: {
      [selector("extsload(bytes32)")]: (data) => (data.endsWith(liquiditySlot) ? word(poolLiquidity) : SLOT0_PRICE_ONE),
      [selector("allowance(address,address)")]: () => {
        if (allowanceFails > 0) {
          allowanceFails--;
          throw new Error("RPC down");
        }
        return word(2n ** 256n - 1n);
      },
      [selector("modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)")]: () =>
        word(0n),
    },
  });
  const driver = new PoolDriver({
    pool,
    publicClient: rpc.publicClient,
    walletClient: rpc.walletClient,
    maxInput: { currency0: 1n, currency1: 1n },
    deadband: 0,
    refill: {
      liquidity: 1000n,
      widthFactor: 4,
      salt: BACKGROUND_SALT,
      maxCount: 2,
      cooldownMs: 1000,
      now: () => nowMs,
    },
  });
  assert.equal(await driver.refillIfThin(), undefined, "600 is not under half of 1000");
  poolLiquidity = 400n;
  // Three RPC failures before anything is sent use up neither the limit nor the cooldown.
  allowanceFails = 3;
  for (let i = 0; i < 3; i++) await assert.rejects(driver.refillIfThin(), /RPC down/);
  assert.equal(rpc.broadcast.length, 0);
  assert.ok(await driver.refillIfThin(), "first refill once the RPC is back");
  assert.equal(rpc.broadcast.length, 1);
  nowMs = 500;
  assert.equal(await driver.refillIfThin(), undefined, "within the cooldown");
  nowMs = 1500;
  assert.ok(await driver.refillIfThin(), "second refill after the cooldown");
  nowMs = 3000;
  await assert.rejects(driver.refillIfThin(), /refill limit reached \(2 since start\)/);
  assert.equal(rpc.broadcast.length, 2);
});
