import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_VAULT } from "./fake.ts";
import { trackLedger, vsHoldOf } from "./ledger.ts";
import { setup } from "./test-helpers.ts";
import type { Fact, JobDecision, MeetingRecord, ScoredResult, TrackLedger } from "./types.ts";

const T0 = Date.parse("2026-12-07T00:00:00.000Z");
const iso = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();

interface Snap {
  h: number;
  price: number;
  /** SOL in the LP and USDC; value = sol × price + usdc. */
  sol: number;
  usdc: number;
  fees?: number;
  jito?: number;
  range?: [number, number];
  /** Out of the pool (the position closed). */
  out?: boolean;
  decisions?: JobDecision[];
  facts?: [string, number][];
  memo?: number | null;
}

function meeting(i: number, s: Snap): MeetingRecord {
  const jito = s.jito ?? 0;
  return {
    id: `V-m${i + 1}`,
    vault: "V",
    number: i + 1,
    wake: { reason: "scheduled", detail: "" },
    startedAt: iso(s.h),
    endedAt: iso(s.h + 0.01),
    checks: [],
    facts: (s.facts ?? []).map(
      ([label, value], k): Fact => ({
        id: `F${k + 1}`,
        label,
        value,
        unit: "usd",
        tool: "hedge_paper",
        source: "paper",
        provider: "coingecko",
        fetchedAt: iso(s.h),
      }),
    ),
    turns: [],
    // A council meeting always decides every job; by default the LP job held (not blocked).
    decisions: s.decisions ?? [heldLp],
    tierChanges: [],
    state: {
      price: s.price,
      valueUsd: (s.sol + jito) * s.price + s.usdc,
      range: { lower: s.range?.[0] ?? 130, upper: s.range?.[1] ?? 150 },
      ...(s.out ? { positionOpen: false } : {}),
      holdings: { lpSol: s.sol, usdc: s.usdc, jitoSol: jito, jitoSolInSol: jito, idleSol: 0 },
      targetSolShare: 0.5,
      readAt: iso(s.h),
      feesUsd: s.fees ?? 0,
      lvr24hUsd: 0.6,
      provider: "solana",
    },
    memo: s.memo === null ? null : { seq: s.memo ?? 100 + i, signature: null, explorer: null, hash: "", at: iso(s.h) },
  };
}

const heldLp: JobDecision = {
  job: "lp",
  tier: 2,
  options: [],
  choice: { kind: "hold" },
  sizeUsd: 0,
  limitUsd: 0,
  nyx: "pass",
  outcome: { status: "held", reason: "no candidate beat the threshold" },
  facts: [],
};

const executed = (job: JobDecision["job"], choice: JobDecision["choice"], costUsd: number): JobDecision => ({
  job,
  tier: 2,
  options: [],
  choice,
  sizeUsd: 0,
  limitUsd: 0,
  nyx: "pass",
  outcome: { status: "executed", source: job === "hedge" ? "paper" : "devnet", signature: null, explorer: null },
  facts: [],
  costUsd,
});

/** The gap to just holding at the series' end: what the breakdown must add up to. */
function gapAtEnd(l: TrackLedger): number {
  const s = l.series?.data;
  assert.ok(s);
  const p0 = s.price[0] as number;
  const v0 = s.vaultUsd[0] as number;
  const hold = v0 * (s.startSolShare * ((s.price.at(-1) as number) / p0) + (1 - s.startSolShare));
  return (s.vaultUsd.at(-1) as number) - hold;
}

const total = (l: TrackLedger) => {
  const b = l.breakdown?.data;
  assert.ok(b);
  return b.fees + b.lvr + b.rebalance + b.lstYield + b.costs + (b.other ?? Number.NaN);
};

describe("track record ledger", () => {
  it("is all null with no meeting, and has only the start value with one", () => {
    const none = trackLedger([], [], null);
    assert.deepEqual(Object.values(none), Array(8).fill(null));
    const one = trackLedger([meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400 })], [], null);
    assert.equal(one.startUsd?.data, 2800);
    assert.equal(one.startUsd?.source, "devnet");
    assert.equal(one.series, null);
    assert.equal(one.breakdown, null);
  });

  it("splits the gap to just holding into fees, costs, rebalancing and LVR, and they add up to it", () => {
    const move = executed(
      "lp",
      { kind: "move_range", candidate: "c1", lower: 128, upper: 146, widthChange: false },
      0.5,
    );
    const swap = executed("rebalance", { kind: "swap", side: "sell_sol", amountUsd: 100 }, 0.2);
    const meetings = [
      meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400, fees: 0, decisions: [move], memo: 7 }),
      meeting(1, { h: 6, price: 136, sol: 10.3, usdc: 1359, fees: 1.5, range: [128, 146], decisions: [swap] }),
      meeting(2, { h: 30, price: 138, sol: 10.1, usdc: 1385, fees: 3.25, range: [128, 146] }),
    ];
    const results: ScoredResult[] = [
      { vault: "V", meeting: "V-m2", job: "rebalance", vsBaseline: 0.001, source: "devnet", at: iso(30) },
    ];
    const l = trackLedger(meetings, results, null);
    const b = l.breakdown?.data;
    assert.ok(b);
    assert.equal(b.fees, 3.25);
    assert.equal(b.costs, -0.5, "the LP move's cost; the swap's is inside its scored result");
    assert.ok(Math.abs(b.rebalance - 0.001 * (meetings[1]?.state.valueUsd ?? Number.NaN)) < 1e-9);
    assert.ok(Math.abs(total(l) - gapAtEnd(l)) < 1e-9, "the breakdown adds up to the gap to just holding");
    // Realized LVR per day is the breakdown's LVR, counted as a loss.
    const days = l.lvr?.data ?? [];
    assert.deepEqual(
      days.map((d) => d.day),
      ["12-07", "12-08"],
    );
    assert.ok(Math.abs(days.reduce((a, d) => a + d.realized, 0) + b.lvr) < 1e-9);
    // Expected: the kept range's 24 h LVR, over the time it was kept (6 h + 24 h).
    assert.ok(Math.abs(days.reduce((a, d) => a + d.expected, 0) - 0.6 * (30 / 24)) < 1e-9);
  });

  it("draws the range history with the move's Memo, and the failed and held moves", () => {
    const move = executed("lp", { kind: "move_range", candidate: "c1", lower: 128, upper: 146, widthChange: false }, 0);
    const failed: JobDecision = { ...move, costUsd: 0, outcome: { status: "failed", reason: "CooldownActive" } };
    const held: JobDecision = { ...move, nyx: "oppose", outcome: { status: "held", reason: "pool 2.6% off" } };
    const l = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400, decisions: [failed], memo: 1 }),
        meeting(1, { h: 2, price: 139, sol: 10, usdc: 1400, decisions: [move], memo: 2 }),
        meeting(2, { h: 4, price: 138, sol: 10, usdc: 1400, range: [128, 146], decisions: [held], memo: 3 }),
        // The owner signed a move between meetings: seen at the next read, with no Memo of ours.
        meeting(3, { h: 6, price: 137, sol: 10, usdc: 1400, range: [125, 150], memo: 4 }),
      ],
      [],
      null,
    );
    const r = l.range?.data;
    assert.ok(r);
    assert.equal(r.hours, 6);
    assert.equal(r.price.length, 25);
    assert.deepEqual(
      r.ranges.map((x) => [Math.round(x.h * 100) / 100, x.lower, x.upper, x.memo]),
      [
        [0, 130, 150, null],
        [2.01, 128, 146, 2],
        [6, 125, 150, null],
      ],
    );
    assert.deepEqual(
      r.events.map((e) => [e.kind, e.memo, e.text]),
      [
        ["failed", 1, "Failed · CooldownActive"],
        ["held", 3, "Held by Nyx · pool 2.6% off"],
      ],
    );
  });

  it("marks a failed close as a failed event too (DES-991)", () => {
    const close = executed("lp", { kind: "close_range", candidate: "exit" }, 0);
    const failed: JobDecision = { ...close, costUsd: 0, outcome: { status: "failed", reason: "send failed" } };
    const l = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400, decisions: [failed], memo: 1 }),
        meeting(1, { h: 2, price: 139, sol: 10, usdc: 1400, memo: 2 }),
      ],
      [],
      null,
    );
    assert.deepEqual(
      l.range?.data.events.map((e) => [e.kind, e.memo, e.text]),
      [["failed", 1, "Failed · send failed"]],
    );
  });

  it("scores the paper short: price, funding and the swing and drawdown it took off", () => {
    const resize = executed("hedge", { kind: "hedge_resize", fromSol: 0, toSol: 5, trigger: "drift" }, 0);
    const l = trackLedger(
      [
        meeting(0, {
          h: 0,
          price: 140,
          sol: 10,
          usdc: 1400,
          decisions: [resize],
          facts: [
            ["Funding against the short, per day", 0.001],
            ["Swing change with the hedge, 24 h", -0.2],
          ],
        }),
        meeting(1, { h: 24, price: 130, sol: 10, usdc: 1400, facts: [["Paper short now", 5]] }),
        meeting(2, { h: 48, price: 135, sol: 10, usdc: 1400, facts: [["Paper short now", 5]] }),
      ],
      [],
      null,
    );
    const days = l.hedgePnl?.data;
    assert.ok(days);
    assert.equal(l.hedgePnl?.source, "paper");
    assert.equal(l.hedgePnl?.provider, "coingecko");
    // Newest first. Day 1: the short gains 5 × 10 and pays a day's funding on 5 × 140.
    assert.deepEqual(
      days.map((d) => d.day),
      ["12-08", "12-07"],
    );
    const d1 = days[1];
    assert.ok(d1);
    assert.equal(d1.price, 50);
    assert.ok(Math.abs(d1.funding + 0.7) < 1e-9);
    assert.equal(d1.swing, -0.2);
    assert.equal(days[0]?.price, -25);
    const h = l.hedge?.data;
    assert.ok(h);
    assert.ok(h.ddTo < h.ddFrom, "the short took some of the drop off");
    assert.ok(h.swingCut < 0);
  });

  it("is filled for the demo vault after two meetings, ending at its last read", async () => {
    const t = setup();
    await t.meet();
    t.clock.advance(60);
    t.vault().price = 141;
    t.vault().valueUsd = (t.vault().holdings.lpSol + t.vault().holdings.idleSol) * 141 + t.vault().holdings.usdc;
    await t.meet();
    t.clock.advance(30);
    const record = await t.agent.record(DEMO_VAULT);
    const l = record.ledger;
    assert.ok(l);
    assert.equal(l.startUsd?.provider, "demo", "the in-memory vault's numbers are tagged demo");
    assert.ok(l.series);
    assert.equal(l.series.data.vaultUsd.length >= 2, true);
    assert.ok(Math.abs(total(l) - gapAtEnd(l)) < 1e-6);
    assert.equal(l.agents, null);
    // The meeting moved the range: its expected LVR is the range it moved to, not the one it left.
    const first = t.agent.store.meetingsOf(DEMO_VAULT)[0];
    const lp = first?.decisions.find((d) => d.job === "lp");
    assert.equal(lp?.outcome.status, "executed");
    assert.equal(lp?.choice.kind === "move_range" ? lp.choice.candidate : null, "price");
    assert.equal(first?.state.lvr24hUsd, 0.74);
  });

  it("carries the short, its funding and the expected LVR over a blocked meeting, with no range event", () => {
    const resize = executed("hedge", { kind: "hedge_resize", fromSol: 0, toSol: 5, trigger: "drift" }, 0);
    const blocked = (job: JobDecision["job"]): JobDecision => ({
      ...executed(job, { kind: "hold" }, 0),
      outcome: { status: "blocked", reason: "Could not read hedge_paper" },
    });
    const outage = meeting(1, { h: 12, price: 135, sol: 10, usdc: 1400, memo: 2 });
    outage.decisions = [blocked("lp"), blocked("rebalance"), blocked("hedge"), blocked("lst")];
    outage.state.lvr24hUsd = null;
    const l = trackLedger(
      [
        meeting(0, {
          h: 0,
          price: 140,
          sol: 10,
          usdc: 1400,
          decisions: [resize],
          facts: [["Funding against the short, per day", 0.001]],
        }),
        outage,
        // A meeting that ran: its hedge job re-sized the short to 4 SOL.
        meeting(2, {
          h: 24,
          price: 130,
          sol: 10,
          usdc: 1400,
          decisions: [executed("hedge", { kind: "hedge_resize", fromSol: 5, toSol: 4, trigger: "drift" }, 0)],
          facts: [["Paper short now", 5]],
        }),
      ],
      [],
      null,
    );
    const days = l.hedgePnl?.data ?? [];
    // The 5 SOL short over the whole day, through the blocked meeting: 5 × (140 − 130).
    assert.ok(Math.abs(days.reduce((a, d) => a + d.price, 0) - 50) < 1e-9);
    assert.ok(
      Math.abs(days.reduce((a, d) => a + d.funding, 0) + (5 * 140 * 0.001 * 0.5 + 5 * 135 * 0.001 * 0.5)) < 1e-9,
    );
    assert.ok(Math.abs((l.lvr?.data ?? []).reduce((a, d) => a + d.expected, 0) - 0.6) < 1e-9);
    assert.deepEqual(
      l.range?.data.shorts.map((x) => x.sol),
      [5, 4],
      "the blocked meeting is skipped, the one that ran is drawn",
    );
    assert.deepEqual(l.range?.data.events, []);
  });

  it("marks the days whose expected LVR came from a meeting on the mainnet market replay (DES-1042)", () => {
    const replayed = {
      ...meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400 }),
      marketReplay: { at: "2026-11-12T00:00:00.000Z" },
    } as MeetingRecord;
    const l = trackLedger(
      [
        replayed,
        meeting(1, { h: 30, price: 140, sol: 10, usdc: 1400 }),
        meeting(2, { h: 60, price: 140, sol: 10, usdc: 1400 }),
      ],
      [],
      null,
    );
    const days = l.lvr?.data ?? [];
    assert.equal(days[0]?.replayed, true);
    assert.equal(days.at(-1)?.replayed, undefined, "the last day's expectation is from a meeting on today's market");
  });

  it("spreads a scored swap's result over its window instead of the stretch right after it", () => {
    const swap = executed("rebalance", { kind: "swap", side: "sell_sol", amountUsd: 100 }, 0);
    // Flat price and holdings: no gap to holding, so each day's realized LVR is only the swap's offset.
    const l = trackLedger(
      [
        meeting(0, { h: 23.8, price: 140, sol: 10, usdc: 1400, decisions: [swap] }),
        meeting(1, { h: 23.9, price: 140, sol: 10, usdc: 1400 }),
        meeting(2, { h: 47.8, price: 140, sol: 10, usdc: 1400 }),
      ],
      [{ vault: "V", meeting: "V-m1", job: "rebalance", vsBaseline: 0.01, source: "devnet", at: iso(47.8) }],
      null,
    );
    // 1% of $2,800 over 24 h, of which 0.2 h falls before midnight.
    assert.ok(Math.abs((l.breakdown?.data.rebalance ?? 0) - 28) < 1e-9);
    const days = l.lvr?.data ?? [];
    assert.deepEqual(
      days.map((d) => d.day),
      ["12-07", "12-08"],
    );
    assert.ok(Math.abs((days[0]?.realized ?? 0) - (28 * 0.2) / 24) < 1e-9);
    assert.ok(Math.abs((days[1]?.realized ?? 0) - (28 * 23.8) / 24) < 1e-9);
  });

  it("keeps the series to 400 points and starts the range history at its window", () => {
    const move = executed("lp", { kind: "move_range", candidate: "c1", lower: 128, upper: 146, widthChange: false }, 0);
    const l = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400 }),
        // A move just before the range window (the last 168 h), first seen inside it.
        meeting(1, { h: 551.9, price: 141, sol: 10, usdc: 1400, decisions: [move] }),
        meeting(2, { h: 720, price: 142, sol: 10, usdc: 1400, range: [128, 146] }),
      ],
      [],
      null,
    );
    assert.equal(l.series?.data.vaultUsd.length, 400);
    assert.equal(l.series?.data.price.length, 400);
    const r = l.range?.data;
    assert.ok(r);
    assert.equal(r.hours, 168);
    assert.deepEqual(
      r.ranges.map((x) => [x.h, x.lower, x.upper]),
      [[0, 128, 146]],
    );
  });

  it("draws no range for a new vault until its first range opens, and none at all before", () => {
    const none = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 0, usdc: 2800, range: [0, 0] }),
        meeting(1, { h: 2, price: 141, sol: 0, usdc: 2800, range: [0, 0] }),
      ],
      [],
      null,
    );
    assert.equal(none.range, null);
    assert.ok(none.series, "the value path is still drawn");
    const opened = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 0, usdc: 2800, range: [0, 0] }),
        meeting(1, { h: 2, price: 141, sol: 10, usdc: 1390, range: [130, 150] }),
      ],
      [],
      null,
    );
    assert.deepEqual(
      opened.range?.data.ranges.map((x) => [x.h, x.lower, x.upper]),
      [[2, 130, 150]],
    );
  });

  it("marks the hours out of the pool, with the Memo of the meeting that left and of the one that came back", () => {
    const exit = executed("lp", { kind: "close_range", candidate: "exit" }, 0);
    const enter = executed(
      "lp",
      { kind: "move_range", candidate: "enter", lower: 132, upper: 152, widthChange: false },
      0,
    );
    const l = trackLedger(
      [
        meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400 }),
        meeting(1, { h: 2, price: 141, sol: 10, usdc: 1400, decisions: [exit] }),
        meeting(2, { h: 4, price: 142, sol: 10, usdc: 1400, out: true }),
        meeting(3, { h: 6, price: 142, sol: 10, usdc: 1400, out: true, decisions: [enter] }),
        meeting(4, { h: 8, price: 142, sol: 10, usdc: 1400, range: [132, 152] }),
      ],
      [],
      null,
    );
    assert.deepEqual(
      l.range?.data.ranges.map((x) => [Math.round(x.h * 100) / 100, x.lower, x.upper, x.memo, x.out ?? false]),
      [
        [0, 130, 150, null, false],
        [2.01, 130, 150, 101, true],
        [6.01, 132, 152, 103, false],
      ],
    );
  });

  it("leaves out a last read older than the newest meeting", () => {
    const meetings = [
      meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400, fees: 0, memo: 1 }),
      meeting(1, { h: 4, price: 141, sol: 10, usdc: 1400, fees: 2, memo: 2 }),
    ];
    const stale = {
      ...(meetings[0]?.state as MeetingRecord["state"]),
      readAt: iso(2),
      feesUsd: 2,
      provider: "solana" as const,
      vault: "V",
    } as unknown as Parameters<typeof trackLedger>[2];
    const l = trackLedger(meetings, [], stale);
    assert.equal(l.series?.data.vaultUsd.length, 5, "the two meetings only: 4 h at a point an hour");
    // Between the meetings the price is their straight line, not the stale read's 140.
    assert.equal(l.series?.data.price[2], 140.5);
    assert.equal(l.breakdown?.data.fees, 2);
    assert.equal(l.startUsd?.data, 2800);
  });

  it("keeps LVR a loss: a left-over that came out as a gain is other, and the parts still add up", () => {
    const meetings = [
      meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400 }),
      // Price unchanged, no fees, yet $30 more: a deposit or noise, not a gain from arbitrage.
      meeting(1, { h: 6, price: 140, sol: 10, usdc: 1430 }),
    ];
    const l = trackLedger(meetings, [], null);
    const b = l.breakdown?.data;
    assert.ok(b);
    assert.equal(b.lvr, 0);
    assert.ok(Math.abs((b.other ?? Number.NaN) - 30) < 1e-9);
    assert.ok(Math.abs(total(l) - gapAtEnd(l)) < 1e-9);
    for (const d of l.lvr?.data ?? []) assert.equal(d.realized, 0);

    // A loss stays LVR, with nothing in other.
    const lost = trackLedger(
      [meetings[0] as MeetingRecord, meeting(1, { h: 6, price: 140, sol: 10, usdc: 1370 })],
      [],
      null,
    );
    assert.ok(Math.abs((lost.breakdown?.data.lvr ?? 0) + 30) < 1e-9);
    assert.equal(lost.breakdown?.data.other, 0);
    assert.ok(Math.abs((lost.lvr?.data ?? []).reduce((a, d) => a + d.realized, 0) - 30) < 1e-9);
  });

  it("tags only the owner move a signed forced request landed in, not a later ordinary one", () => {
    const meetings = [
      meeting(0, { h: 0, price: 140, sol: 10, usdc: 1400, range: [130, 150] }),
      meeting(1, { h: 3, price: 140, sol: 10, usdc: 1400, range: [131, 151] }), // the forced move, owner-signed
      meeting(2, { h: 10, price: 140, sol: 10, usdc: 1400, range: [132, 152] }), // the owner's own move later
      meeting(3, { h: 200, price: 140, sol: 10, usdc: 1400, range: [133, 153] }), // a week on, another of their own
    ];
    const asked = { job: "lp" as const, status: "signed" as const, forced: true as const };
    const request = { ...asked, createdAt: iso(1), signedAt: iso(2) };
    const l = trackLedger(meetings.slice(0, 3), [], null, [request]);
    assert.deepEqual(
      (l.range?.data.ranges ?? []).map((r) => [r.lower, r.forced ?? false]),
      [
        [130, false],
        [131, true],
        [132, false],
      ],
    );
    // A week on the forced move is before the window: the request must not tag a move inside it.
    const week = trackLedger(meetings, [], null, [request]);
    assert.ok(!(week.range?.data.ranges ?? []).some((r) => r.forced));
    // A request not yet signed tags nothing.
    const pending = trackLedger(meetings, [], null, [
      { ...asked, status: "pending", createdAt: iso(1), signedAt: null },
    ]);
    assert.ok(!(pending.range?.data.ranges ?? []).some((r) => r.forced));
  });
});

describe("track record ledger with the owner's deposits and withdrawals (DES-1029)", () => {
  // A vault 30% SOL at 140 that earns a little each hour; the owner takes half out at 2.5 h and puts ~142 back at 4.5 h.
  const snaps: Snap[] = [
    { h: 0, price: 140, sol: 2.142857, usdc: 700, fees: 0 },
    { h: 1, price: 141, sol: 2.142857, usdc: 702, fees: 2 },
    { h: 2, price: 139, sol: 2.142857, usdc: 704, fees: 4 },
    { h: 3, price: 140, sol: 1.0714285, usdc: 353, fees: 5 },
    { h: 4, price: 142, sol: 1.0714285, usdc: 354, fees: 6 },
    { h: 5, price: 141, sol: 1.3714285, usdc: 455, fees: 7 },
    { h: 6, price: 140, sol: 1.3714285, usdc: 456, fees: 8 },
  ];
  const meetings = snaps.map((s, i) => meeting(i, s));
  const flows = [
    { at: iso(2.5), usd: -(1.0714285 * 140 + 352) },
    { at: iso(4.5), usd: 0.3 * 141.5 + 100 },
  ];

  it("counts neither as a loss or gain: the end gap is the position card's vs. just holding", () => {
    const raw = trackLedger(meetings, [], null);
    const l = trackLedger(meetings, [], null, [], flows);
    const card = vsHoldOf(meetings, null, flows).value;
    assert.ok(card !== null);
    const start = l.startUsd?.data as number;
    assert.ok(gapAtEnd(raw) / start < -0.3, "without flows the withdrawal looks like a loss");
    assert.ok(Math.abs(gapAtEnd(l) / start - card) < 1e-9, `${gapAtEnd(l) / start} vs ${card}`);
    assert.ok(Math.abs(card) < 0.02, "the vault itself only drifted");
  });

  it("draws no jump at a flow, and the breakdown still adds up to the gap", () => {
    const l = trackLedger(meetings, [], null, [], flows);
    const v = l.series?.data.vaultUsd ?? [];
    for (let i = 1; i < v.length; i++) {
      assert.ok(Math.abs((v[i] as number) / (v[i - 1] as number) - 1) < 0.03, `step ${i}: ${v[i - 1]} → ${v[i]}`);
    }
    assert.ok(Math.abs(total(l) - gapAtEnd(l)) < 1e-9);
    // Fees after the withdrawal are counted at the flow-free size: about twice what the half-size vault took in.
    const fees = l.breakdown?.data.fees as number;
    assert.ok(fees > 8, `fees ${fees}`);
  });

  it("takes a point a flow lands near as the value between its clear neighbours", () => {
    const near = snaps.map((s, i) => meeting(i, s));
    const l = trackLedger(
      near,
      [],
      null,
      [],
      [{ at: new Date(Date.parse(iso(3)) - 30_000).toISOString(), usd: flows[0]?.usd as number }],
    );
    const v = l.series?.data.vaultUsd ?? [];
    const card = vsHoldOf(near, null, [
      { at: new Date(Date.parse(iso(3)) - 30_000).toISOString(), usd: flows[0]?.usd as number },
    ]).value;
    assert.ok(card !== null);
    assert.ok(Math.abs(gapAtEnd(l) / (l.startUsd?.data as number) - card) < 1e-9);
    assert.ok(
      v.every((x) => x > 900),
      "no point drops to the half-size vault",
    );
  });

  it("starts and ends where the card does when a flow lands near the first or last point", () => {
    const at = (h: number, sec: number) => new Date(Date.parse(iso(h)) + sec * 1000).toISOString();
    // The first deposit lands 30 s before the first read, and a withdrawal 30 s before the last one.
    const edges = [{ at: at(0, -30), usd: 1000 }, ...flows, { at: at(6, -30), usd: -50 }];
    const l = trackLedger(meetings, [], null, [], edges);
    const card = vsHoldOf(meetings, null, edges).value;
    assert.ok(card !== null);
    assert.equal(
      l.series?.data.vaultUsd.length,
      snaps.length - 2,
      "the first and last reads are left out, as on the card",
    );
    assert.ok(Math.abs(gapAtEnd(l) / (l.startUsd?.data as number) - card) < 1e-9, `${gapAtEnd(l)} vs ${card}`);
    assert.ok(Math.abs(total(l) - gapAtEnd(l)) < 1e-9);
  });

  it("gives a point a flow lands near the gap between its neighbours' at its own price", () => {
    // SOL spikes at the read 30 s after a deposit; the reads either side are clear of it.
    const spiked = snaps.map((x, i) => meeting(i, x.h === 3 ? { ...x, price: 152 } : x));
    const at3 = new Date(Date.parse(iso(3)) - 30_000).toISOString();
    const l = trackLedger(spiked, [], null, [], [{ at: at3, usd: 100 }]);
    const s = l.series?.data;
    assert.ok(s);
    const gap = (i: number) =>
      (s.vaultUsd[i] as number) -
      (s.vaultUsd[0] as number) *
        (s.startSolShare * ((s.price[i] as number) / (s.price[0] as number)) + 1 - s.startSolShare);
    assert.ok(Math.abs(gap(3) - (gap(2) + gap(4)) / 2) < 1e-6, `${gap(2)} ${gap(3)} ${gap(4)}`);
  });

  it("weighs the paper short's P&L at the flow-free size", () => {
    const resize = executed("hedge", { kind: "hedge_resize", fromSol: 0, toSol: 1, trigger: "drift" }, 0);
    // SOL rises to 150 after the withdrawal, so the short loses there.
    const hedged = snaps.map((x, i) => {
      const m = meeting(i, { ...x, price: x.h >= 4 ? 150 : x.price, facts: [["Paper short now", 1]] });
      return i === 0 ? { ...m, decisions: [resize] } : m;
    });
    const withFlows = trackLedger(hedged, [], null, [], flows).hedgePnl?.data ?? [];
    const raw = trackLedger(hedged, [], null).hedgePnl?.data ?? [];
    const sum = (d: typeof raw) => d.reduce((a, x) => a + x.price + x.funding, 0);
    assert.ok(raw.length > 0);
    // After the half withdrawal the flow-free vault is about twice the real one, so the short counts about twice.
    assert.ok(Math.abs(sum(withFlows)) > Math.abs(sum(raw)) * 1.2, `${sum(withFlows)} vs ${sum(raw)}`);
  });

  it("keeps the real values when a flow cannot be valued", () => {
    const l = trackLedger(meetings, [], null, [], [{ at: iso(2.5), usd: null }]);
    assert.deepEqual(l.series?.data.vaultUsd, trackLedger(meetings, [], null).series?.data.vaultUsd);
  });
});
