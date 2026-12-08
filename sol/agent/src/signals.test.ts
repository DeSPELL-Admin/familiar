import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OutsideSignals as DataSignals, Sourced as DataSourced } from "@familiar/sol-data";
import { MeetingBusyError } from "./council.ts";
import { demoSignals, FakeData, fixedClock } from "./fake.ts";
import { NoReadingYetError, SignalWatch, WatcherSignals } from "./signals.ts";
import type { MeetingRecord } from "./types.ts";

function reading(oi: number | null): DataSourced<DataSignals> {
  const s = demoSignals({ oi, fundingVs: null });
  return {
    source: "coingecko",
    provider: "coingecko",
    tool: "outside_signals",
    fetchedAt: "2026-12-08T13:00:00.000Z",
    cached: false,
    data: {
      openInterestUsd: 1_000_000,
      openInterestChange1h: s.openInterestChange1h,
      fundingHourly: s.fundingHourly,
      fundingAverage: s.fundingAverage,
      fundingVsAverage: s.fundingVsAverage,
      volatility: null,
      signals: s.signals,
      risk: s.risk,
      wake: { ...s.wake, reason: "outside", kinds: [] },
      historyHours: 2,
    },
  } as unknown as DataSourced<DataSignals>;
}

describe("outside signals", () => {
  it("a meeting reuses the watch loop's fresh reading and checks again once it is stale", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let checks = 0;
    const feed = new WatcherSignals({
      watcher: {
        check: async () => {
          checks += 1;
          return reading(0.3);
        },
      },
      clock,
    });
    await feed.check();
    clock.advance(9);
    assert.equal((await feed.latest()).data.openInterestChange1h, 0.3);
    assert.equal(checks, 1);
    clock.advance(2);
    await feed.latest();
    assert.equal(checks, 2);
  });

  it("the API's view never checks once a reading exists, so a page load cannot use up a wake", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let checks = 0;
    const feed = new WatcherSignals({
      watcher: {
        check: async () => {
          checks += 1;
          return reading(0.3);
        },
      },
      clock,
    });
    await feed.check();
    clock.advance(60);
    const view = await feed.latest({ view: true });
    assert.equal(checks, 1);
    assert.equal(view.fetchedAt, "2026-12-08T13:00:00.000Z");
    // A meeting past the fresh window checks again.
    await feed.latest();
    assert.equal(checks, 2);
  });

  it("the API's view never checks, even before the first reading", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let checks = 0;
    const feed = new WatcherSignals({
      watcher: {
        check: async () => {
          checks += 1;
          return reading(0.3);
        },
      },
      clock,
    });
    await assert.rejects(feed.latest({ view: true }), NoReadingYetError);
    assert.equal(checks, 0);
  });

  it("a wake a meeting's own check decides goes to the loop, which meets every vault on it", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let next = reading(0.3);
    const feed = new WatcherSignals({ watcher: { check: async () => next }, clock });
    // The loop's reading went stale (its tick is still meeting other vaults): a meeting checks and the wake is decided.
    const inMeeting = await feed.latest();
    assert.equal(inMeeting.data.wake.on, true);
    // At the loop's next check the watcher no longer wakes on it (already woken), but the loop still meets everyone.
    next = reading(null);
    const met: string[] = [];
    const watch = new SignalWatch({
      feed,
      vaults: () => ["A", "B"],
      meet: async (vault, wake) => {
        met.push(`${vault}: ${wake.detail}`);
        return {} as MeetingRecord;
      },
      everyMinutes: 5,
    });
    const tick = await watch.tick();
    assert.equal(tick.woke, true);
    assert.deepEqual(met, [`A: ${inMeeting.data.wake.detail}`, `B: ${inMeeting.data.wake.detail}`]);
    assert.equal(feed.takeMissedWake(), null);
    assert.equal((await watch.tick()).woke, false);
  });

  it("a meeting and the loop sharing one check wake every vault once, not again at the next tick", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let release: () => void = () => undefined;
    let next = reading(0.3);
    const feed = new WatcherSignals({
      watcher: {
        check: async () => {
          await new Promise<void>((r) => {
            release = r;
          });
          return next;
        },
      },
      clock,
    });
    const met: string[] = [];
    const watch = new SignalWatch({
      feed,
      vaults: () => ["A", "B"],
      meet: async (vault) => {
        met.push(vault);
        return {} as MeetingRecord;
      },
      everyMinutes: 5,
    });
    // Either order: a meeting starts the check and the loop joins it, or the loop starts it and a meeting joins.
    for (const meetingFirst of [true, false]) {
      met.length = 0;
      next = reading(0.3);
      const both = meetingFirst ? [feed.latest(), watch.tick()] : [watch.tick(), feed.latest()];
      await new Promise((r) => setTimeout(r, 0));
      release();
      await Promise.all(both);
      assert.deepEqual(met, ["A", "B"]);
      assert.equal(feed.takeMissedWake(), null);
      clock.advance(11);
    }
  });

  it("the loop does not check while there is no vault to wake (a wake would be used up on no meeting)", async () => {
    let checks = 0;
    let vaults: string[] = [];
    const watch = new SignalWatch({
      feed: {
        check: async () => {
          checks += 1;
          return { ...reading(0.3), data: { ...reading(0.3).data } } as never;
        },
      },
      vaults: () => vaults,
      meet: async () => ({}) as MeetingRecord,
      everyMinutes: 5,
    });
    assert.equal((await watch.tick()).woke, false);
    assert.equal(checks, 0);
    vaults = ["A"];
    await watch.tick();
    assert.equal(checks, 1);
  });

  it("two callers at once share one check, so a wake is decided once", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    let checks = 0;
    const feed = new WatcherSignals({
      watcher: {
        check: async () => {
          checks += 1;
          await new Promise((r) => setTimeout(r, 5));
          return reading(0.3);
        },
      },
      clock,
    });
    await Promise.all([feed.check(), feed.latest()]);
    assert.equal(checks, 1);
  });

  it("the watch loop meets every vault on a wake, skips a vault already meeting, and survives a failed check", async () => {
    const data = new FakeData(fixedClock("2026-12-08T13:00:00.000Z"));
    const met: { vault: string; detail: string; details: string[] }[] = [];
    const watch = new SignalWatch({
      feed: data,
      vaults: () => ["A", "B"],
      meet: async (vault, wake) => {
        if (vault === "B") throw new MeetingBusyError("busy");
        met.push({ vault, detail: wake.detail, details: wake.details });
        return {} as MeetingRecord;
      },
      everyMinutes: 5,
    });
    const tick = await watch.tick();
    assert.deepEqual([tick.woke, tick.met, tick.busy], [true, ["A"], ["B"]]);
    assert.deepEqual(met, [
      {
        vault: "A",
        detail: "open interest +24% in 1h",
        details: ["open interest +24% in 1h", "funding 3.1× its 7-day average"],
      },
    ]);

    data.outsideNow = demoSignals({ wake: false });
    assert.equal((await watch.tick()).woke, false);

    data.check = async () => {
      throw new Error("CoinGecko 429");
    };
    assert.equal((await watch.tick()).error, "CoinGecko 429");
  });

  it("a meeting woken by signals names every one of them to Lumen and Nyx", async () => {
    const { Agent } = await import("./app.ts");
    const { DEMO_VAULT, demoModel, FakeProgram, demoVault } = await import("./fake.ts");
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const data = new FakeData(clock);
    const model = demoModel();
    const agent = new Agent({
      data,
      stakePool: data,
      program: new FakeProgram(clock, [demoVault()]),
      model,
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [DEMO_VAULT],
    });
    const wake = data.outsideNow.wake;
    const m = await agent.council.meet(DEMO_VAULT, {
      reason: "outside",
      detail: wake.detail ?? "",
      details: wake.details,
    });
    assert.deepEqual(m.wake.details, ["open interest +24% in 1h", "funding 3.1× its 7-day average"]);
    const prompts = model.calls.map((c) => c.prompt);
    assert.ok(prompts.some((p) => p.includes("Woke on: open interest +24% in 1h; funding 3.1× its 7-day average.")));
    assert.ok(prompts.some((p) => p.includes("An outside risk signal is on: open interest +24% in 1h; funding 3.1×")));
  });
});
