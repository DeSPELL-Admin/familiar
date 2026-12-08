import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getDerivatives, readDerivatives, summarize } from "../derivatives.ts";
import { type Candle, readOhlcv } from "../ohlcv.ts";
import { SOLANA_PERP_EXCHANGES } from "../pools.ts";
import { recording, routeFor, testClient } from "../test-helpers.ts";
import {
  type DerivativeSample,
  FileSampleStore,
  fundingAverage,
  MemorySampleStore,
  openInterestChange,
  ReadOnlySampleStore,
  sampleFrom,
} from "./history.ts";
import { volatilityFrom } from "./volatility.ts";
import { judgeSignals, SignalWatcher } from "./watch.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const MIN = 60_000;
const HOUR = 3_600_000;

/** The recorded SOL perps (2026-12-08) as a sample taken at `atMs`. */
function recordedSample(atMs: number): DerivativeSample {
  const tickers = readDerivatives(recording("derivatives-sol.json").body);
  return sampleFrom(new Date(atMs).toISOString(), summarize(tickers, SOLANA_PERP_EXCHANGES));
}

/** The same markets with open interest times `oi` and funding times `funding`. */
function scaled(s: DerivativeSample, atMs: number, oi = 1, funding = 1): DerivativeSample {
  const markets = Object.fromEntries(
    Object.entries(s.markets).map(([k, m]) => [
      k,
      {
        openInterestUsd: m.openInterestUsd === null ? null : m.openInterestUsd * oi,
        fundingHourly: m.fundingHourly === null ? null : m.fundingHourly * funding,
      },
    ]),
  );
  return { at: new Date(atMs).toISOString(), markets };
}

/** Samples every `everyMin` minutes from `fromMs` to `toMs`, funding from `fundingAt`. */
function series(fromMs: number, toMs: number, everyMin: number, fundingAt: (ms: number) => number): DerivativeSample[] {
  const out: DerivativeSample[] = [];
  for (let t = fromMs; t <= toMs; t += everyMin * MIN) {
    out.push({
      at: new Date(t).toISOString(),
      markets: { "x:SOL": { openInterestUsd: 1e8, fundingHourly: fundingAt(t) } },
    });
  }
  return out;
}

function recordedCandles(): Candle[] {
  return readOhlcv(recording("pool-ohlcv-1m.json").body);
}

describe("derivatives samples", () => {
  it("keeps every market apart, by venue and symbol (GMX lists three SOL markets)", () => {
    const s = recordedSample(NOW_MS);
    assert.deepEqual(Object.keys(s.markets).sort(), [
      "gmx-perpetuals-v2-solana:SOL/USD[USDC-USDC]",
      "gmx-perpetuals-v2-solana:SOL/USD[WSOL-USDC]",
      "gmx-perpetuals-v2-solana:SOL/USD[WSOL-WSOL]",
      "hyperliquid:SOL-USD",
      "lighter:SOL_USDC",
      "pacifica:SOL-PERP_USDC",
    ]);
  });

  it("open interest change over an hour, on the markets both samples have", () => {
    const now = recordedSample(NOW_MS);
    const hourAgo = scaled(now, NOW_MS - HOUR, 1 / 1.24);
    const c = openInterestChange([hourAgo, scaled(now, NOW_MS - 30 * MIN), now]);
    assert.ok(c !== null);
    assert.ok(Math.abs(c.change - 0.24) < 1e-9);
    assert.equal(c.markets, 6);
    assert.equal(c.fromAt, hourAgo.at);

    // Hyperliquid missing from the newer answer: compared without it, not read as its open interest vanishing.
    const { "hyperliquid:SOL-USD": _, ...rest } = now.markets;
    const c2 = openInterestChange([scaled(now, NOW_MS - HOUR), { at: now.at, markets: rest }]);
    assert.equal(c2?.markets, 5);
    assert.ok(Math.abs(c2?.change ?? 1) < 1e-9);
  });

  it("no open interest change without a sample within 10 minutes of the hour mark", () => {
    const now = recordedSample(NOW_MS);
    assert.equal(openInterestChange([now]), null);
    assert.equal(openInterestChange([scaled(now, NOW_MS - 30 * MIN), now]), null);
    assert.equal(openInterestChange([scaled(now, NOW_MS - 71 * MIN), now]), null);
    assert.ok(openInterestChange([scaled(now, NOW_MS - 69 * MIN), now]) !== null);
  });

  it("funding average: null under 24 h, the hours collected until 7 days, then 7 days", () => {
    const flat = (ms: number) => (ms < NOW_MS - 2 * HOUR ? 0.00001 : 0.00004);
    assert.equal(fundingAverage(series(NOW_MS - 23 * HOUR, NOW_MS, 10, flat)), null);

    const a = fundingAverage(series(NOW_MS - 26 * HOUR, NOW_MS, 10, () => 0.00001));
    assert.ok(a !== null);
    assert.equal(a.windowHours, 26);
    assert.ok(Math.abs(a.hourly - 0.00001) < 1e-15);

    const week = fundingAverage(series(NOW_MS - 9 * 24 * HOUR, NOW_MS, 30, () => 0.00002));
    assert.equal(week?.windowHours, 168);
  });

  it("funding average is time-weighted and starts after the last gap over 6 hours", () => {
    // Dense samples at a high rate for 1 h, sparse at a low rate for 25 h: time, not sample count, sets the average.
    const dense = series(NOW_MS - HOUR, NOW_MS, 1, () => 0.0001);
    const sparse = series(NOW_MS - 26 * HOUR, NOW_MS - HOUR - 60 * MIN, 60, () => 0);
    const a = fundingAverage([...sparse, ...dense]);
    assert.ok(a !== null);
    assert.ok(a.hourly < 0.00001, `time-weighted, got ${a.hourly}`);

    // A 7-hour gap: only the 20 hours after it count, under 24 h, so no average.
    const before = series(NOW_MS - 40 * HOUR, NOW_MS - 27 * HOUR, 10, () => 0.00001);
    const after = series(NOW_MS - 20 * HOUR, NOW_MS, 10, () => 0.00001);
    assert.equal(fundingAverage([...before, ...after]), null);
  });

  it("a file store appends, reloads, prunes and skips a torn last line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sol-signals-"));
    try {
      const store = new FileSampleStore(join(dir, "nested", "samples.jsonl"));
      assert.deepEqual(await store.load(), []);
      await store.append(scaled(recordedSample(NOW_MS), NOW_MS - 2 * HOUR));
      await store.append(recordedSample(NOW_MS));
      await writeFile(store.path, `${await readFile(store.path, "utf8")}{"at":"2026-12-08T12:05`);
      assert.equal((await store.load()).length, 2);
      // The next sample starts a new line rather than being glued onto the torn one.
      await store.append(scaled(recordedSample(NOW_MS), NOW_MS + 5 * MIN));
      assert.equal((await store.load()).length, 3);
      await store.prune(new Date(NOW_MS - HOUR).toISOString());
      const kept = await store.load();
      assert.deepEqual(
        kept.map((s) => s.at),
        [NOW, new Date(NOW_MS + 5 * MIN).toISOString()],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("pool volatility on 1-minute candles", () => {
  it("measures the last hour against the whole window on the same candles (recorded)", () => {
    const v = volatilityFrom(recordedCandles());
    assert.ok(v.lastHourHourly !== null && v.dayHourly !== null && v.ratio !== null);
    assert.ok(v.candlesLastHour >= 50 && v.candlesLastHour <= 60);
    assert.equal(v.candlesDay, 1000);
    assert.ok(Math.abs(v.ratio - v.lastHourHourly / v.dayHourly) < 1e-12);
    assert.ok(v.ratio < 2, `a calm recorded hour, ratio ${v.ratio}`);
  });

  it("a jumpy last hour reads well above the day", () => {
    const candles = recordedCandles().sort((a, b) => a.t - b.t);
    const end = (candles.at(-1) as Candle).t + 60;
    // Every move in the last hour three times as big.
    let prevOld = 0;
    let prevNew = 0;
    const jumpy = candles.map((c) => {
      if (c.t < end - 3_600) {
        prevOld = c.close;
        prevNew = c.close;
        return c;
      }
      const next = prevNew * (c.close / prevOld) ** 3;
      prevOld = c.close;
      prevNew = next;
      return { ...c, open: next, high: next, low: next, close: next };
    });
    const v = volatilityFrom(jumpy);
    assert.ok(v.ratio !== null && v.ratio >= 2, `ratio ${v.ratio}`);
  });

  it("windows end now: with the newest candle over 10 minutes old there is no last-hour reading", () => {
    const candles = recordedCandles();
    const end = Math.max(...candles.map((c) => c.t)) + 60;
    const fresh = volatilityFrom(candles, end + 5 * 60);
    assert.equal(fresh.stale, false);
    assert.ok(fresh.lastHourHourly !== null);
    const lagging = volatilityFrom(candles, end + 30 * 60);
    assert.equal(lagging.stale, true);
    assert.equal(lagging.newestAgeMin, 30);
    assert.equal(lagging.ratio, null);
    const s = judgeSignals({ oi: null, fundingHourly: null, fundingAvg: null, historyHours: 0, volatility: lagging });
    assert.equal(s[2]?.waiting, "The pool's newest candle is 30 min old, so the last hour cannot be measured.");
  });

  it("too few trades: no reading", () => {
    const v = volatilityFrom(recordedCandles().slice(0, 10));
    assert.equal(v.lastHourHourly, null);
    assert.equal(v.ratio, null);
  });
});

describe("outside signals: wake or not (recorded data)", () => {
  const calm = volatilityFrom(recordedCandles());

  it("wakes: open interest +24% in an hour", () => {
    const now = recordedSample(NOW_MS);
    const w = new SignalWatcher(testClient([], NOW).client, new MemorySampleStore());
    const out = w.judge([scaled(now, NOW_MS - HOUR, 1 / 1.24), now], 142.5e6, 0.0000125, calm, NOW_MS);
    assert.equal(out.wake.on, true);
    assert.equal(out.wake.detail, "open interest +24% in 1h");
    assert.deepEqual(out.wake.kinds, ["open-interest"]);
    assert.equal(out.risk, true);
  });

  it("does not wake: open interest flat, funding without 24 h of history, a calm hour", () => {
    const now = recordedSample(NOW_MS);
    const w = new SignalWatcher(testClient([], NOW).client, new MemorySampleStore());
    const out = w.judge([scaled(now, NOW_MS - HOUR, 1 / 1.03), now], 142.5e6, 0.0000125, calm, NOW_MS);
    assert.equal(out.wake.on, false);
    assert.equal(out.wake.detail, null);
    assert.equal(out.risk, false);
    const [oi, funding, vol] = out.signals;
    assert.equal(oi?.text, "open interest +3.0% in 1h");
    assert.equal(funding?.waiting, "Funding average needs 24 h of unbroken samples: 1.0 h so far.");
    assert.equal(funding?.value, null);
    assert.equal(vol?.on, false);
    assert.match(vol?.text ?? "", /^volatility 0\.\d× the day's$/);
  });

  it("open interest dropping 25% wakes too (longs liquidated)", () => {
    const s = judgeSignals({
      oi: { change: -0.25, fromAt: "", toAt: "", fromUsd: 1, toUsd: 0.75, markets: 6 },
      fundingHourly: null,
      fundingAvg: null,
      volatility: calm,
      historyHours: 2,
    });
    assert.equal(s[0]?.on, true);
    assert.equal(s[0]?.text, "open interest −25% in 1h");
  });

  it("funding 3× its average names the window: 26-hour before 7 days, 7-day after", () => {
    const base = { oi: null, volatility: calm, historyHours: 26 };
    const f = (hourly: number, avg: number, windowHours: number) =>
      judgeSignals({
        ...base,
        fundingHourly: hourly,
        fundingAvg: { hourly: avg, windowHours, fromAt: "", toAt: "", samples: 100 },
      })[1];
    assert.equal(f(0.00004, 0.0000129, 26)?.text, "funding 3.1× its 26-hour average");
    assert.equal(f(0.00004, 0.0000129, 26)?.on, true);
    assert.equal(f(0.00004, 0.0000129, 168)?.text, "funding 3.1× its 7-day average");
    assert.equal(f(-0.00004, 0.0000129, 168)?.on, true);
    // 3× of almost nothing is noise; so is any multiple of an average near zero.
    assert.equal(f(0.000003, 0.000001, 26)?.on, false);
    const nearZero = f(0.0000125, 0.0000001, 168);
    assert.equal(nearZero?.on, false);
    assert.equal(nearZero?.value, null);
    assert.equal(nearZero?.waiting, "Funding has averaged near zero, so a multiple of it means little.");
    assert.equal(f(0.00002, 0.0000129, 26)?.on, false);
  });

  it("shown values round toward zero, so a signal just under its threshold never reads as the threshold", () => {
    const s = judgeSignals({
      oi: { change: 0.197, fromAt: "", toAt: "", fromUsd: 1, toUsd: 1.197, markets: 6 },
      fundingHourly: null,
      fundingAvg: null,
      historyHours: 2,
      volatility: { ...calm, ratio: 1.96 },
    });
    assert.equal(s[0]?.on, false);
    assert.equal(s[0]?.text, "open interest +19% in 1h");
    const small = judgeSignals({
      oi: { change: -0.0099, fromAt: "", toAt: "", fromUsd: 1, toUsd: 0.9901, markets: 6 },
      fundingHourly: null,
      fundingAvg: null,
      historyHours: 2,
      volatility: null,
    });
    // A small move keeps a decimal rather than reading as "−0%".
    assert.equal(small[0]?.text, "open interest −0.9% in 1h");
    assert.equal(s[2]?.on, false);
    assert.equal(s[2]?.text, "volatility 1.9× the day's");
  });

  it("the funding wait counts unbroken hours, not all the history", () => {
    const before = series(NOW_MS - 40 * HOUR, NOW_MS - 27 * HOUR, 10, () => 0.00001);
    const after = series(NOW_MS - 20 * HOUR, NOW_MS, 10, () => 0.00001);
    const w = new SignalWatcher(testClient([], NOW).client, new MemorySampleStore());
    const out = w.judge([...before, ...after], 1, 0.00001, calm, NOW_MS);
    assert.equal(out.historyHours, 40);
    assert.equal(out.signals[1]?.waiting, "Funding average needs 24 h of unbroken samples: 20.0 h so far.");
  });

  it("several signals at once: the chip shows the first, the record lists them all", () => {
    const now = recordedSample(NOW_MS);
    const w = new SignalWatcher(testClient([], NOW).client, new MemorySampleStore());
    const out = w.judge([scaled(now, NOW_MS - HOUR, 1 / 1.24), now], 1, null, { ...calm, ratio: 2.3 }, NOW_MS);
    assert.equal(out.wake.detail, "open interest +24% in 1h");
    assert.deepEqual(out.wake.details, ["open interest +24% in 1h", "volatility 2.3× the day's"]);
    assert.deepEqual(out.wake.kinds, ["open-interest", "volatility"]);
  });

  it("volatility 2× the day's wakes", () => {
    const s = judgeSignals({
      oi: null,
      fundingHourly: null,
      fundingAvg: null,
      historyHours: 0,
      volatility: { ...calm, ratio: 2.3 },
    });
    assert.equal(s[2]?.on, true);
    assert.equal(s[2]?.text, "volatility 2.3× the day's");
    assert.equal(s[0]?.waiting, "Open interest change needs an hour of samples: 0 min so far.");
  });

  it("a signal that stays on wakes once an hour; one that went off and came back wakes at once", () => {
    const now = recordedSample(NOW_MS);
    const w = new SignalWatcher(testClient([], NOW).client, new MemorySampleStore());
    const at = (ms: number, oi: number) =>
      w.judge([scaled(now, ms - HOUR, 1 / oi), scaled(now, ms)], 1, null, calm, ms).wake.on;
    assert.equal(at(NOW_MS, 1.24), true);
    assert.equal(at(NOW_MS + 5 * MIN, 1.25), false);
    assert.equal(at(NOW_MS + 10 * MIN, 1.02), false);
    assert.equal(at(NOW_MS + 15 * MIN, 1.3), true);
    assert.equal(at(NOW_MS + 45 * MIN, 1.3), false);
    assert.equal(at(NOW_MS + 75 * MIN, 1.3), true);
  });

  it("check(): samples CoinGecko into the store, reads the candles, and says why it woke", async () => {
    const ohlcv = recording("pool-ohlcv-1m.json");
    const page = ohlcv.body as { data: { attributes: { ohlcv_list: unknown[] } } };
    const empty = { ...page, data: { ...page.data, attributes: { ...page.data.attributes, ohlcv_list: [] } } };
    const candlesRoute = routeFor(ohlcv);
    // The clock a minute after the newest recorded candle, so the candles are fresh.
    const endMs = (Math.max(...recordedCandles().map((c) => c.t)) + 120) * 1000;
    const { client } = testClient(
      [
        routeFor(recording("derivatives-sol.json")),
        // The first page is the recording; paging further back finds nothing more.
        { match: (u) => candlesRoute.match(u) && !u.searchParams.has("before_timestamp"), body: ohlcv.body },
        { match: (u) => candlesRoute.match(u), body: empty },
      ],
      new Date(endMs).toISOString(),
    );
    const store = new MemorySampleStore([scaled(recordedSample(endMs), endMs - HOUR, 1 / 1.24)]);
    const out = await new SignalWatcher(client, store).check();
    assert.equal(out.tool, "outside_signals");
    assert.equal(out.source, "mainnet-data");
    assert.equal(out.data.wake.on, true);
    assert.equal(out.data.wake.detail, "open interest +24% in 1h");
    assert.ok(out.data.volatility?.ratio !== null && out.data.volatility?.ratio !== undefined);
    assert.equal((await store.load()).length, 2);
  });

  it("check() stores a cached answer another caller fetched, once", async () => {
    const { client } = testClient([routeFor(recording("derivatives-sol.json"))], NOW);
    const store = new MemorySampleStore([scaled(recordedSample(NOW_MS), NOW_MS - HOUR, 1 / 1.24)]);
    // The meeting reads derivatives first on the same client; the watcher's read is then answered from the cache.
    await getDerivatives(client);
    const w = new SignalWatcher(client, store);
    assert.equal((await w.check()).data.wake.on, true);
    assert.equal((await store.load()).length, 2);
    await w.check();
    assert.equal((await store.load()).length, 2);
  });

  it("check() on a read-only store judges with the new sample but writes nothing", async () => {
    const { client } = testClient([routeFor(recording("derivatives-sol.json"))], NOW);
    const inner = new MemorySampleStore([scaled(recordedSample(NOW_MS), NOW_MS - HOUR, 1 / 1.24)]);
    // No candle route: the volatility signal waits, the others still count.
    const out = await new SignalWatcher(client, new ReadOnlySampleStore(inner)).check();
    assert.equal(out.data.wake.detail, "open interest +24% in 1h");
    assert.equal(out.data.volatility, null);
    assert.equal(out.data.signals[2]?.waiting, "The pool's candles could not be read.");
    assert.equal((await inner.load()).length, 1);
  });
});
