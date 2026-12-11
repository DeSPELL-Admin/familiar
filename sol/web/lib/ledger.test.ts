import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MeetingSummary, TrackRecord, VaultView } from "./api-types.ts";
import {
  axisTicks,
  baselineAt,
  breakdownCells,
  breakdownTotal,
  demoLedger,
  filterLog,
  hedgeTotal,
  inSol,
  type LogRow,
  lastBeats,
  ledgerFromRecord,
  logCsv,
  lstTotalSol,
  lvrAxis,
  scoredCounts,
  scoreText,
  spanText,
  tierSteps,
} from "./ledger.ts";

const demo = demoLedger();

describe("demo track record", () => {
  it("the breakdown adds up to the vault's gap to just holding at the end of the chart", () => {
    const s = demo.series;
    const b = demo.breakdown;
    assert.ok(s && b && demo.startUsd);
    const end = baselineAt(s, s.price.length - 1);
    const gapUsd = (end.vault - end.hold) * demo.startUsd;
    assert.equal(Math.round(breakdownTotal(b) * 100), 1635);
    assert.ok(Math.abs(gapUsd - breakdownTotal(b)) < 0.005, `${gapUsd} vs ${breakdownTotal(b)}`);
  });

  it("41 scored calls, 32 beat their baseline, split per job as the tiles say", () => {
    const c = scoredCounts(demo.results);
    assert.deepEqual(c, {
      lp: { scored: 24, beat: 18 },
      rebalance: { scored: 8, beat: 6 },
      hedge: { scored: 6, beat: 5 },
      lst: { scored: 3, beat: 3 },
    });
  });

  it("each job's last results agree with the log's latest rows", () => {
    assert.deepEqual(lastBeats(demo.results, "lp", 3), [true, false, true]);
    const lp = demo.results
      .filter((r) => r.job === "lp")
      .slice(-3)
      .map((r) => r.vsBaseline);
    const logged = demo.log
      .filter((r) => r.kind === "lp" && r.score)
      .reverse()
      .map((r) => r.score?.value);
    assert.deepEqual(lp, logged);
  });

  it("the LST rows add up to the LST card (+0.0021 SOL)", () => {
    assert.equal(lstTotalSol(demo.log).toFixed(4), "0.0021");
  });

  it("the paper hedge total is the sum of its days", () => {
    assert.ok(demo.hedgePnl);
    assert.equal(hedgeTotal(demo.hedgePnl).toFixed(2), "0.99");
  });

  it("in SOL, All SOL is flat and All USDC moves against the price", () => {
    const s = demo.series;
    assert.ok(s);
    const i = s.price.length - 1;
    const b = baselineAt(s, i);
    assert.ok(Math.abs(inSol(s, i, b.sol)) < 1e-12);
    const p0 = s.price[0] ?? 0;
    const pi = s.price[i] ?? 0;
    assert.ok(Math.abs(inSol(s, i, b.usdc) - (p0 / pi - 1)) < 1e-12);
  });

  it("tier steps start at each job's first tier and follow its changes in order", () => {
    const steps = tierSteps(demo.tierChanges, demo.startedAt);
    assert.deepEqual(
      steps.lp.map((s) => [s.tier, s.by]),
      [
        [0, "start"],
        [1, "results"],
        [2, "results"],
        [1, "owner"],
        [2, "owner"],
      ],
    );
    assert.deepEqual(
      steps.hedge.map((s) => s.tier),
      [0, 1],
    );
  });

  it("a job with no tier change on record stays at its current tier", () => {
    const now = { lp: { tier: 2 }, rebalance: { tier: 1 }, hedge: { tier: 1 }, lst: { tier: 2 } } as const;
    const steps = tierSteps([], demo.startedAt, now);
    assert.deepEqual(
      [steps.lp, steps.rebalance, steps.hedge, steps.lst].map((s) => s.map((x) => x.tier)),
      [[2], [1], [1], [2]],
    );
    assert.equal(tierSteps(demo.tierChanges, demo.startedAt, now).lp[0]?.tier, 0, "a change's `from` wins");
  });
});

describe("spanText", () => {
  it("names a week, a day and a half, and a fresh vault's minutes", () => {
    assert.equal(spanText(7), "7 days");
    assert.equal(spanText(38 / 24), "38 hours");
    assert.equal(spanText(12 / 1440), "12 min");
    assert.equal(spanText(0), "1 min");
  });
});

describe("log", () => {
  it("filters by job and writes the CSV the table shows", () => {
    const lst = filterLog(demo.log, "lst");
    assert.ok(lst.every((r) => r.kind === "lst"));
    const csv = logCsv(lst);
    assert.deepEqual(csv[0], ["Time", "Job", "What", "vs. baseline", "Source", "Memo"]);
    assert.equal(csv.length, lst.length + 1);
    assert.equal(csv[1]?.[3], "Scored when unstaked");
    assert.equal(csv[2]?.[3], "+0.0002 SOL");
    assert.equal(csv[2]?.[4], "Devnet");
  });

  it("writes each kind of result the way the table does", () => {
    const row = {
      at: "",
      kind: "lp" as const,
      what: "",
      unscored: null,
      source: null,
      explorer: null,
      tx: false,
      memo: null,
    };
    assert.equal(scoreText({ ...row, score: { value: -0.0021, unit: "share" } }), "−0.21%");
    assert.equal(scoreText({ ...row, score: { value: -0.23, unit: "swing" } }), "swing −23%");
    assert.equal(scoreText({ ...row, score: null, unscored: "failed" }), "Nothing moved · not scored");
    assert.equal(scoreText({ ...row, score: null }), "—");
  });
});

describe("ledgerFromRecord", () => {
  it("keeps what the API carries and leaves the rest null", () => {
    const view = {
      program: "9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y",
      depositUsd: 500,
      reference: { provider: "coingecko" },
      tiers: {
        lp: { tier: 1, cap: 2 },
        rebalance: { tier: 0, cap: 2 },
        hedge: { tier: 0, cap: 1 },
        lst: { tier: 0, cap: 2 },
      },
    } as unknown as VaultView;
    const record: TrackRecord = {
      vault: "V",
      results: [
        { vault: "V", meeting: "m-2", job: "lp", vsBaseline: -0.001, source: "devnet", at: "2026-12-08T02:00:00.000Z" },
        { vault: "V", meeting: "V-m1", job: "lp", vsBaseline: 0.002, source: "devnet", at: "2026-12-08T01:00:00.000Z" },
      ],
      byJob: {
        lp: { scored: 2, beat: 1 },
        rebalance: { scored: 0, beat: 0 },
        hedge: { scored: 0, beat: 0 },
        lst: { scored: 0, beat: 0 },
      },
      tierChanges: [
        {
          id: "t1",
          vault: "V",
          job: "lp",
          from: 0,
          to: 1,
          by: "results",
          reason: "4 of 5 beat holding",
          results: [],
          at: "2026-12-08T03:00:00.000Z",
          memo: { seq: 7, signature: null, explorer: null, hash: "h", at: "2026-12-08T03:00:00.000Z" },
        },
        // The owner's own signed raise (DES-1038): its transaction beside the Memo.
        {
          id: "t2",
          vault: "V",
          job: "hedge",
          from: 0,
          to: 2,
          by: "owner",
          reason: "The owner raised it with their signature",
          results: [],
          at: "2026-12-08T02:30:00.000Z",
          memo: null,
          tx: { signature: "OwnerSig", explorer: "https://explorer.solana.com/tx/OwnerSig?cluster=devnet" },
        },
      ],
      memos: [
        {
          seq: 7,
          signature: "S",
          explorer: "https://explorer.solana.com/tx/S?cluster=devnet",
          hash: "h",
          at: "2026-12-08T03:00:00.000Z",
          kind: "tier",
          vault: "V",
          text: "",
        },
      ],
    };
    const meetings = [
      {
        id: "V-m1",
        number: 1,
        wake: { reason: "owner", detail: "" },
        endedAt: "2026-12-08T01:00:00.000Z",
        lines: [],
        memo: { seq: 1, signature: null, explorer: null, hash: "m", at: "2026-12-08T01:00:00.000Z" },
      },
    ] as unknown as MeetingSummary[];
    const l = ledgerFromRecord(record, view, meetings);
    assert.deepEqual(scoredCounts(l.results), record.byJob);
    assert.equal(l.startedAt, "2026-12-08T01:00:00.000Z");
    assert.deepEqual(
      l.log.map((r) => r.kind),
      ["tier", "tier", "lp", "lp"],
    );
    assert.equal(l.log[0]?.memo?.explorer, "https://explorer.solana.com/tx/S?cluster=devnet");
    assert.deepEqual([l.log[0]?.tx, l.log[0]?.explorer], [false, null], "a results change has only its Memo");
    assert.deepEqual(
      [l.log[1]?.tx, l.log[1]?.explorer],
      [true, "https://explorer.solana.com/tx/OwnerSig?cluster=devnet"],
      "the owner's signed raise links its transaction",
    );
    assert.equal(l.log[3]?.memo?.seq, 1, "the result's row carries its meeting's memo");
    assert.equal(l.log[3]?.what, "LP range · scored from council #1");
    assert.equal(l.stamp.provider, "solana");
    for (const k of ["series", "breakdown", "hedge", "range", "lvr", "hedgePnl", "agents", "lst"] as const)
      assert.equal(l[k], null, k);
  });

  it("fills the history sections from the agent's ledger, each with its own tag", () => {
    const t = {
      lp: { tier: 0, cap: 2 },
      rebalance: { tier: 0, cap: 2 },
      hedge: { tier: 0, cap: 1 },
      lst: { tier: 0, cap: 2 },
    };
    const view = {
      reference: { provider: "coingecko" },
      depositUsd: 12,
      program: "P",
      tiers: t,
    } as unknown as VaultView;
    const at = "2026-12-08T15:00:00.000Z";
    const stamped = <T>(data: T, source: "devnet" | "paper") => ({
      data,
      source,
      provider: "solana" as const,
      fetchedAt: at,
    });
    const record = {
      vault: "V",
      results: [],
      byJob: {},
      tierChanges: [],
      memos: [],
      ledger: {
        startUsd: stamped(12, "devnet"),
        series: stamped({ start: at, days: 1, price: [60, 61], vaultUsd: [12, 12.1], startSolShare: 0.9 }, "devnet"),
        breakdown: stamped({ fees: 0.1, lvr: -0.02, rebalance: 0, lstYield: 0, costs: 0 }, "devnet"),
        hedge: null,
        range: null,
        lvr: stamped([{ day: "12-08", expected: 0.01, realized: 0.02 }], "devnet"),
        hedgePnl: stamped([{ day: "12-08", shortSol: 0.1, price: 0.01, funding: 0, cost: 0, swing: -0.1 }], "paper"),
        agents: null,
      },
    } as unknown as TrackRecord;
    const l = ledgerFromRecord(record, view, []);
    assert.equal(l.series?.vaultUsd.length, 2);
    assert.equal(l.breakdown?.fees, 0.1);
    assert.equal(l.hedge, null);
    assert.equal(l.agents, null);
    assert.deepEqual(l.tags.lvr, { source: "devnet", stamp: { provider: "solana", fetchedAt: at } });
    assert.equal(l.tags.hedgePnl?.source, "paper");
    assert.equal(l.tags.hedge, undefined, "a null section keeps the screen's default tag");
  });

  it("logs a rehearsal's forced move, unscored, and counts Other in the breakdown", () => {
    const t = {
      lp: { tier: 1, cap: 2 },
      rebalance: { tier: 0, cap: 2 },
      hedge: { tier: 0, cap: 1 },
      lst: { tier: 0, cap: 2 },
    };
    const view = {
      reference: { provider: "coingecko" },
      depositUsd: 12,
      program: "P",
      tiers: t,
    } as unknown as VaultView;
    const meetings = [
      {
        id: "V-m3",
        number: 3,
        endedAt: "2026-12-09T01:00:00.000Z",
        memo: null,
        wake: { kind: "scheduled", detail: "" },
        lines: [
          { job: "lp", choice: "move_range", status: "executed", forced: true },
          { job: "hedge", choice: "hedge_resize", status: "executed" },
        ],
      },
    ] as unknown as MeetingSummary[];
    const record = { vault: "V", results: [], byJob: {}, tierChanges: [], memos: [] } as unknown as TrackRecord;
    const l = ledgerFromRecord(record, view, meetings);
    const rows = l.log.filter((r) => r.kind !== "tier");
    assert.equal(rows.length, 1, "only the forced line; a plain executed line has no row until it is scored");
    assert.equal(rows[0]?.unscored, "forced");
    assert.equal(scoreText(rows[0] as LogRow), "Forced (rehearsal) · not scored");
    const total = breakdownTotal({ fees: 1, lvr: -0.5, rebalance: 0, lstYield: 0, costs: -0.1, other: 0.2 });
    assert.ok(Math.abs(total - 0.6) < 1e-9);
  });

  it("logs the council's holds and stops, unscored, with the meeting's Memo", () => {
    const view = {
      reference: { provider: "coingecko" },
      tiers: {
        lp: { tier: 0, cap: 2 },
        rebalance: { tier: 0, cap: 2 },
        hedge: { tier: 0, cap: 2 },
        lst: { tier: 0, cap: 2 },
      },
    } as unknown as VaultView;
    const record = {
      vault: "V",
      results: [],
      byJob: {},
      tierChanges: [],
      memos: [],
    } as unknown as TrackRecord;
    const memo = {
      seq: 2,
      signature: "S",
      explorer: "https://explorer.solana.com/tx/S?cluster=devnet",
      hash: "h",
      at: "",
    };
    const meetings = [
      {
        id: "V-m2",
        number: 2,
        wake: { reason: "owner", detail: "" },
        endedAt: "2026-12-08T14:25:51.860Z",
        lines: [
          { job: "lp", choice: "hold", status: "held" },
          { job: "rebalance", choice: "swap", status: "blocked" },
          { job: "hedge", choice: "hedge_resize", status: "executed" },
        ],
        memo,
      },
    ] as unknown as MeetingSummary[];
    const l = ledgerFromRecord(record, view, meetings);
    assert.deepEqual(
      l.log.map((r) => [r.kind, r.what, scoreText(r)]),
      [
        ["lp", "LP range · held · council #2", "Held · not scored"],
        ["rebalance", "Rebalance · swap blocked · council #2", "Nothing moved · not scored"],
      ],
    );
    assert.equal(l.log[0]?.memo?.seq, 2);
    assert.equal(l.startedAt, "2026-12-08T14:25:51.860Z");
    assert.equal(logCsv(l.log)[1]?.at(-1), "#2");

    const sent = [{ ...meetings[0], memo: { ...memo, unconfirmed: true } }] as unknown as MeetingSummary[];
    const u = ledgerFromRecord(record, view, sent);
    assert.equal(u.log[0]?.memo?.unconfirmed, true);
    assert.equal(logCsv(u.log)[1]?.at(-1), "#2 (unconfirmed)");

    // A failed exit (DES-991): the vault is still in the pool, so the line names the choice, not "left the pool".
    const exit = [
      { ...meetings[0], lines: [{ job: "lp", choice: "close_range", status: "failed" }] },
    ] as unknown as MeetingSummary[];
    assert.equal(ledgerFromRecord(record, view, exit).log[0]?.what, "LP range · leave the pool failed · council #2");
  });
});

it("axisTicks: dates for two days or more, clock times on round steps for a new vault", () => {
  const long = axisTicks("2026-11-01T00:00:00.000Z", 30);
  assert.equal(long.length, 31);
  assert.deepEqual(long[0], { at: 0, label: "11-01" });
  assert.equal(long[30]?.label, "12-01");

  // 13 hours from 03:20 UTC: the date, then every 3 hours, the last marked UTC.
  const short = axisTicks("2026-12-08T03:20:00.000Z", 13 / 24);
  assert.deepEqual(
    short.map((t) => t.label),
    ["12-08", "06:00", "09:00", "12:00", "15:00 UTC"],
  );
  assert.ok(short.every((t) => t.at >= 0 && t.at <= 1));

  // Across midnight the 00:00 step shows the new date.
  assert.deepEqual(
    axisTicks("2026-12-08T17:40:00.000Z", 13 / 24).map((t) => t.label),
    ["12-08", "21:00", "12-09", "03:00", "06:00 UTC"],
  );

  // 40 minutes: 10-minute steps; a step too near the start is skipped.
  assert.deepEqual(
    axisTicks("2026-12-08T10:01:00.000Z", 40 / 1440).map((t) => t.label),
    ["12-08", "10:10", "10:20", "10:30", "10:40 UTC"],
  );
});

describe("breakdown cells on a small vault (DES-1041)", () => {
  const small = { fees: 0.0042, lvr: -0.0031, rebalance: 0, lstYield: 0.0004, costs: -0.0009, other: 0.0006 };

  it("shows every part with an amount, so the cells add up to the total", () => {
    const cells = breakdownCells(small, "JUP");
    assert.deepEqual(
      cells.map(([name]) => name),
      ["Fees", "LVR · price drift", "Rebalance", "JitoSOL yield", "Swap and tx costs", "Other"],
    );
    const sum = cells.reduce((a, [, v]) => a + v, 0);
    assert.ok(Math.abs(sum - breakdownTotal(small)) < 1e-12);
  });

  it("leaves out Other at zero, and JitoSOL yield on a JUP vault that has none", () => {
    const names = breakdownCells({ ...small, lstYield: 0, other: 0 }, "JUP").map(([name]) => name);
    assert.deepEqual(names, ["Fees", "LVR · price drift", "Rebalance", "Swap and tx costs"]);
    assert.ok(breakdownCells({ ...small, lstYield: 0 }, "SOL").some(([name]) => name === "JitoSOL yield"));
  });
});

describe("Track record cells and the LVR axis at the edges (DES-1041)", () => {
  it("keeps a dust part as a cell only from $0.000001 up", () => {
    const b = { fees: 0, lvr: 0, rebalance: 0, lstYield: 0.000_000_5, costs: 0, other: 0.000_001 };
    const names = breakdownCells(b, "JUP").map(([name]) => name);
    assert.ok(!names.includes("JitoSOL yield"));
    assert.ok(names.includes("Other"));
  });

  it("keeps the quarter-dollar grid from $1 up on a vault with real LVR", () => {
    assert.deepEqual(lvrAxis([0.3, 0.6]), { top: 1, step: 0.25, grid: [0, 0.25, 0.5, 0.75, 1] });
    assert.deepEqual(lvrAxis([1.1]).grid, [0, 0.25, 0.5, 0.75, 1, 1.25]);
    assert.deepEqual(lvrAxis([0, 0]).grid, [0, 0.25, 0.5, 0.75, 1]);
  });

  it("scales a small vault's days so the bars show", () => {
    const axis = lvrAxis([0.0013, 0.0004]);
    assert.equal(axis.step, 0.0005);
    assert.deepEqual(axis.grid, [0, 0.0005, 0.001, 0.0015]);
    assert.ok(axis.top >= 0.0013);
  });
});
