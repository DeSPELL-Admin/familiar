import assert from "node:assert/strict";
import { test } from "node:test";
import { type PoolSnapshot, WAKE_ON_MAX } from "@familiar/shared";
import type { VaultView } from "../collector/chain.ts";
import type { CalendarEvent } from "./calendar.ts";
import {
  COINBASE_TICKER_URL,
  fundingAlert,
  HYPERLIQUID_INFO_URL,
  nextEvent,
  OUTSIDE_LINES,
  OutsideFeed,
  outsidePort,
  outsideRead,
  outsideSignalSource,
  outsideWakeOn,
  outsideWakeSignals,
} from "./feed.ts";

const T0 = Date.parse("2026-12-06T03:00:00Z");
const MINUTE = 60_000;

interface Market {
  /** null: the field comes back as JSON null. */
  funding: number | null;
  oi: number | null;
  mark: number;
  history: number[];
  spot: number | null;
  down: Set<"ctx" | "history" | "spot">;
}

/** A fetch answering like Hyperliquid's info endpoint and Coinbase's ticker, counting each kind of request. */
function fakeMarket(market: Market, calls: string[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u === HYPERLIQUID_INFO_URL) {
      const body = JSON.parse(String(init?.body)) as { type: string; coin?: string; startTime?: number };
      calls.push(body.type);
      if (body.type === "metaAndAssetCtxs") {
        if (market.down.has("ctx")) return new Response("busy", { status: 429 });
        return json([
          { universe: [{ name: "BTC" }, { name: "HBAR" }] },
          [
            { funding: "0.0000125", openInterest: "100", markPx: "90000" },
            {
              funding: market.funding === null ? null : String(market.funding),
              openInterest: market.oi === null ? null : String(market.oi),
              markPx: String(market.mark),
            },
          ],
        ]);
      }
      if (body.type === "fundingHistory") {
        if (market.down.has("history")) throw new TypeError("fetch failed");
        assert.equal(body.coin, "HBAR");
        const start = body.startTime ?? 0;
        return json(
          market.history.map((rate, i) => ({
            coin: "HBAR",
            fundingRate: String(rate),
            premium: "0",
            time: start + i * 3_600_000,
          })),
        );
      }
    }
    if (u === COINBASE_TICKER_URL) {
      calls.push("ticker");
      if (market.down.has("spot")) return new Response("{}", { status: 503 });
      return json({ price: market.spot === null ? null : String(market.spot), time: new Date().toISOString() });
    }
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
}

const CAL: CalendarEvent[] = [
  { name: "US CPI release", at: "2026-12-06T08:00:00Z" },
  { name: "FOMC rate decision", at: "2026-12-09T19:00:00Z" },
];

function setup(o: Partial<Market> = {}) {
  const market: Market = {
    funding: 0.00001,
    oi: 1_000_000,
    mark: 0.045,
    history: Array.from({ length: 168 }, () => 0.00001),
    spot: 0.045,
    down: new Set(),
    ...o,
  };
  const calls: string[] = [];
  const logs: string[] = [];
  const now = { t: T0 };
  const feed = new OutsideFeed({
    fetch: fakeMarket(market, calls),
    now: () => now.t,
    log: (l) => logs.push(l),
    calendar: CAL,
  });
  return { market, calls, logs, now, feed };
}

test("outside: reads funding, its 7-day average, the exchange price and the next release; quiet values raise no alert", async () => {
  const { feed, calls } = setup();
  await feed.refresh();
  assert.deepEqual(calls.sort(), ["fundingHistory", "metaAndAssetCtxs", "ticker"]);
  const read = feed.read(0.0449);
  assert.deepEqual(read.failed, []);
  assert.deepEqual(
    read.signals.map((s) => [
      s.id,
      Number(s.value.toPrecision(3)),
      s.baseline === null ? null : Number(s.baseline.toPrecision(3)),
      s.alert,
    ]),
    [
      ["funding", 0.00001, 0.00001, false],
      ["spot-gap", -0.00222, 0.045, false],
      ["event", 5, null, true],
    ],
    "no open-interest change before an hour of reads; CPI is 5 hours out, inside the 6-hour window",
  );
  assert.equal(read.signals.find((s) => s.id === "event")?.name, "US CPI release");
});

test("outside: each source is read at most once a minute (the funding history every 30 minutes), even when asked at once", async () => {
  const { feed, calls, now } = setup();
  await Promise.all([feed.refresh(), feed.refresh()]);
  assert.equal(calls.length, 3);
  now.t = T0 + 30_000;
  await feed.refresh();
  assert.equal(calls.length, 3);
  now.t = T0 + MINUTE;
  await feed.refresh();
  assert.deepEqual(calls.slice(3).sort(), ["metaAndAssetCtxs", "ticker"]);
  now.t = T0 + 30 * MINUTE;
  await feed.refresh();
  assert.ok(calls.slice(5).includes("fundingHistory"));
});

test("outside: a source that fails drops only its own signals, is logged once, and is tried again a minute on", async () => {
  const { feed, market, logs, now } = setup({ down: new Set(["ctx"]) });
  await feed.refresh();
  let read = feed.read(0.0449);
  assert.deepEqual(read.failed, ["hyperliquid"]);
  assert.deepEqual(
    read.signals.map((s) => s.id),
    ["spot-gap", "event"],
  );
  now.t = T0 + MINUTE;
  await feed.refresh();
  assert.equal(logs.filter((l) => l.includes("could not be read")).length, 1, "logged once while it keeps failing");
  market.down.clear();
  now.t = T0 + 2 * MINUTE;
  await feed.refresh();
  read = feed.read(0.0449);
  assert.deepEqual(read.failed, []);
  assert.ok(read.signals.some((s) => s.id === "funding"));
  assert.ok(logs.some((l) => l.includes("read again")));

  // Coinbase down and the funding history unreadable: funding stays, with no average; the gap is missing.
  const other = setup({ down: new Set(["spot", "history"]) });
  await other.feed.refresh();
  const r = other.feed.read(0.0449);
  assert.deepEqual(r.failed, ["coinbase"]);
  assert.deepEqual(
    r.signals.map((s) => [s.id, s.baseline]),
    [
      ["funding", null],
      ["event", null],
    ],
  );
});

test("outside: a null where a number should be is a failed source, never a zero", async () => {
  for (const [o, failed] of [
    [{ oi: null }, "hyperliquid"],
    [{ funding: null }, "hyperliquid"],
    [{ spot: null }, "coinbase"],
  ] as const) {
    const { feed } = setup(o);
    await feed.refresh();
    const read = feed.read(0.0449);
    assert.deepEqual(read.failed, [failed], JSON.stringify(o));
    assert.ok(!read.signals.some((x) => x.id === (failed === "coinbase" ? "spot-gap" : "funding")));
  }
});

test("outside: a value older than 10 minutes counts as missing, and the source as failed", async () => {
  const { feed, market, now } = setup();
  await feed.refresh();
  market.down = new Set(["ctx", "spot", "history"]);
  now.t = T0 + 10 * MINUTE;
  await feed.refresh();
  assert.deepEqual(feed.read(0.0449).failed, [], "10 minutes old still counts");
  now.t = T0 + 10 * MINUTE + 1;
  await feed.refresh();
  const read = feed.read(0.0449);
  assert.deepEqual(read.failed, ["hyperliquid", "coinbase"]);
  assert.deepEqual(
    read.signals.map((s) => s.id),
    ["event"],
  );
});

test("outside: the open-interest change compares with the read about an hour back", async () => {
  const { feed, market, now } = setup();
  for (let minute = 0; minute <= 60; minute++) {
    now.t = T0 + minute * MINUTE;
    if (minute === 60) market.oi = 1_250_000;
    await feed.refresh();
  }
  const oi = feed.read(0.045).signals.find((s) => s.id === "open-interest");
  assert.ok(oi);
  assert.ok(Math.abs(oi.value - 0.25) < 1e-9);
  assert.ok(Math.abs((oi.baseline ?? 0) - 1_250_000 * 0.045) < 1e-6);
  assert.equal(oi.alert, true);
});

test("outside: alert lines for funding, the exchange gap and releases", () => {
  const L = OUTSIDE_LINES;
  assert.equal(fundingAlert(0.00004, 0.000001), false, "under the hourly line");
  assert.equal(fundingAlert(-0.00006, 0.000001), true, "over the line either way, 3x the average");
  assert.equal(fundingAlert(0.00006, 0.00003), false, "over the line but only 2x a high average");
  assert.equal(fundingAlert(0.00006, null), false, "no average: twice the line");
  assert.equal(fundingAlert(0.0001, null), true);
  const values = {
    funding: null,
    fundingAverage: null,
    openInterest: null,
    spot: { price: 1, at: T0 },
    failed: [],
  };
  const gap = (pool: number) => outsideRead(values, pool, T0, []).signals[0];
  assert.equal(gap(1 - L.spotGap + 0.0001)?.alert, false);
  assert.equal(gap(1 - L.spotGap)?.alert, true);
  assert.equal(gap(1 + L.spotGap + 0.0001)?.alert, true);
  assert.equal(outsideRead(values, null, T0, []).signals.length, 0, "no pool price: no gap");
  const at = (hours: number) => nextEvent([{ name: "x", at: new Date(T0 + hours * 3_600_000).toISOString() }], T0);
  assert.equal(at(-1.01), null, "more than an hour after it");
  assert.equal(at(-0.5)?.hours, -0.5);
  assert.equal(at(24 * 31), null, "beyond 30 days");
  const event = (hours: number) =>
    outsideRead({ ...values, spot: null }, null, T0, [
      { name: "x", at: new Date(T0 + hours * 3_600_000).toISOString() },
    ]).signals[0]?.alert;
  assert.equal(event(6.01), false);
  assert.equal(event(6), true);
  assert.equal(event(-1), true);
});

test("outside: wake signals carry ids, alerts as on, and short chip text with numbers only", () => {
  const read = outsideRead(
    {
      funding: { rate: -0.00006, at: T0 },
      fundingAverage: { rate: 0.0000062, at: T0 },
      openInterest: { coins: 1e6, usd: 45_000, change1h: 0.22, at: T0 },
      spot: { price: 0.04537, at: T0 },
      failed: [],
    },
    0.0446,
    T0,
    CAL,
  );
  const signals = outsideWakeSignals(read);
  assert.deepEqual(
    signals.map((s) => [s.id, s.reason, s.on]),
    [
      ["outside:funding", "outside", true],
      ["outside:open-interest", "outside", true],
      ["outside:spot-gap", "outside", true],
      ["outside:event", "outside", true],
    ],
  );
  assert.deepEqual(
    signals.map((s) => s.wakeOn),
    ["funding 9.7× its 7-day average", "open interest +22% in 1h", "pool 1.7% below Coinbase", "US CPI release in 5h"],
  );
  for (const s of signals) assert.ok(Array.from(s.wakeOn).length <= WAKE_ON_MAX, s.wakeOn);
  assert.equal(
    outsideWakeOn({ id: "event", value: -0.25, baseline: null, alert: true, name: "US CPI release" }),
    "US CPI release out 15 min ago",
  );
  assert.equal(
    outsideWakeOn({ id: "event", value: 80, baseline: null, alert: false, name: "FOMC rate decision" }),
    "FOMC rate decision in 3 days",
  );
});

test("outside: Hedera vaults only; the wake source reads the pool price as USD per HBAR", async () => {
  const { feed } = setup({ spot: 0.05 });
  const source = outsideSignalSource(feed, { "hedera-testnet": "currency1" });
  const view = { vault: "0x000000000000000000000000000000000000a001" } as unknown as VaultView;
  // The pool's unit is HBAR per USD here (base is currency1): 20 HBAR per USD is 0.05 USD per HBAR.
  const snapshot = { price: 20 } as PoolSnapshot;
  assert.deepEqual(await source("unichain-sepolia", view, snapshot), []);
  const signals = await source("hedera-testnet", view, snapshot);
  const gap = signals.find((s) => s.id === "outside:spot-gap");
  assert.ok(gap && !gap.on && /^pool 0\.0% above Coinbase$/.test(gap.wakeOn), gap?.wakeOn);
  const port = outsidePort(feed, ["hedera-testnet"]);
  assert.equal(port.covers("unichain-sepolia"), false);
  assert.equal(port.covers("hedera-testnet"), true);
  await assert.rejects(port.read("unichain-sepolia", 1));
  assert.equal((await port.read("hedera-testnet", 0.05)).signals[0]?.id, "funding");
});
