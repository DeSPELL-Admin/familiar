import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FlowBar, ScoringContext } from "@familiar/sol-data";
import { demoVault, fixedClock } from "./fake.ts";
import { priceAt, ResultBook, ratioAt, scoreDecision } from "./results.ts";
import { ScoringContexts } from "./scoring.ts";
import type { JobChoice, JobDecision, MeetingRecord, VaultSnapshot } from "./types.ts";

const T0 = Date.parse("2026-12-07T12:00:00.000Z") / 1000;
const DAY = 86_400;
const WINDOW_MS = DAY * 1000;

/** 15-minute bars: the mainnet price sits at 100 until T0, then at 110 for the next day. */
function bars(): FlowBar[] {
  const out: FlowBar[] = [];
  for (let t = T0 - DAY; t < T0 + DAY; t += 900) {
    const close = t + 900 <= T0 ? 100 : 110;
    out.push({ t, seconds: 900, low: close - 0.5, high: close + 0.5, close, volumeUsd: 1_000_000 });
  }
  return out;
}

function context(): ScoringContext {
  const points = [
    { t: T0 - DAY, ratio: 1.2 },
    { t: T0, ratio: 1.2 },
    { t: T0 + DAY, ratio: 1.212 },
  ];
  return {
    market: { bars: bars(), stats: {}, reference: 110 },
    lst: { data: { points, last: points[2] } },
    params: { feeRate: 0.0004, ourFeeRate: 0.002, activeLiquidity: 1_000_000, tickSpacing: 64 },
  } as unknown as ScoringContext;
}

function state(): VaultSnapshot {
  const v = demoVault();
  return {
    price: v.price,
    valueUsd: v.valueUsd,
    range: v.range,
    holdings: v.holdings,
    targetSolShare: v.targetSolShare,
    readAt: new Date(T0 * 1000).toISOString(),
  };
}

function meeting(choice: JobChoice, job: JobDecision["job"], costFact?: number): MeetingRecord {
  const decision = {
    job,
    choice,
    outcome: { status: "executed", source: "devnet", signature: "sig", explorer: null },
  } as unknown as JobDecision;
  return {
    id: `m-${job}`,
    vault: "V",
    endedAt: new Date(T0 * 1000).toISOString(),
    state: state(),
    facts: costFact === undefined ? [] : [{ label: "Center on price: cost", value: costFact }],
    decisions: [decision],
  } as unknown as MeetingRecord;
}

const only = (m: MeetingRecord) => m.decisions[0] as JobDecision;

describe("scored results (sol/data raw functions)", () => {
  it("reads the price and ratio at a time, and nothing past the data", () => {
    const ctx = context();
    assert.equal(priceAt(ctx.market.bars, T0), 100);
    assert.equal(priceAt(ctx.market.bars, T0 + 900), 110);
    assert.equal(priceAt(ctx.market.bars, T0 + DAY + 1), null);
    assert.equal(ratioAt(ctx, T0 + DAY), 1.212);
    assert.equal(ratioAt(ctx, T0 + DAY + 1), null);
  });

  it("a SOL sale scores the fee kept against the SOL it gave up as the price rose", () => {
    const m = meeting({ kind: "swap", side: "sell_sol", amountUsd: 100 }, "rebalance");
    const r = scoreDecision(context(), m, only(m), WINDOW_MS);
    assert.ok(r);
    // 100 x (1 - 0.002) - 100 x 1.1 = -10.2, as a share of the vault when the meeting began.
    assert.ok(Math.abs(r.vsBaseline * m.state.valueUsd - -10.2) < 1e-9, `${r.vsBaseline * m.state.valueUsd}`);
    assert.equal(r.at, new Date((T0 + DAY) * 1000).toISOString());
    assert.equal(r.job, "rebalance");
  });

  it("a stake scores the JitoSOL ratio's rise, at the end price", () => {
    const m = meeting({ kind: "stake", sol: 1 }, "lst");
    const r = scoreDecision(context(), m, only(m), WINDOW_MS);
    assert.ok(r);
    // 1 SOL x 1% ratio gain x vault price x (110 / 100).
    assert.ok(Math.abs(r.vsBaseline - (0.01 * m.state.price * 1.1) / m.state.valueUsd) < 1e-9);
  });

  it("a move to the same range scores 0 without a cost, and loses its cost with one", () => {
    const { lower, upper } = state().range;
    const choice: JobChoice = { kind: "move_range", candidate: "price", lower, upper, widthChange: false };
    const free = meeting(choice, "lp", 0);
    const r0 = scoreDecision(context(), free, only(free), WINDOW_MS);
    assert.ok(r0 && Math.abs(r0.vsBaseline) < 1e-12, `${r0?.vsBaseline}`);
    const paid = meeting(choice, "lp", 1);
    const r1 = scoreDecision(context(), paid, only(paid), WINDOW_MS);
    assert.ok(r1 && r1.vsBaseline < 0);
  });

  it("waits for the window and the data, then keeps the score", async () => {
    const clock = fixedClock(new Date((T0 + DAY - 60) * 1000).toISOString());
    let ctx = context();
    const contexts = new ScoringContexts(async () => ctx, { ttlMs: 0 });
    const m = meeting({ kind: "swap", side: "sell_sol", amountUsd: 100 }, "rebalance");
    const book = new ResultBook({ contexts, meetings: () => [m], clock, windowHours: 24 });
    assert.deepEqual(await book.scored("V", null), []);
    clock.advance(1);
    const [first] = await book.scored("V", null);
    assert.ok(first);
    // New data later does not change a kept score.
    ctx = { ...context(), params: { ...context().params, ourFeeRate: 0.5 } };
    assert.deepEqual(await book.scored("V", null), [first]);
    assert.deepEqual(await book.scored("V", "2099-01-01T00:00:00.000Z"), []);
    assert.deepEqual(await book.scored("other", null), []);
  });

  it("waits for a vault's pool to be known, and scores with that pool's context (DES-991)", async () => {
    const clock = fixedClock(new Date((T0 + DAY + 1) * 1000).toISOString());
    const asked: string[] = [];
    const contexts = new ScoringContexts(async (pool) => {
      asked.push(pool);
      return context();
    });
    let pool: string | null = null;
    const m = meeting({ kind: "swap", side: "sell_sol", amountUsd: 100 }, "rebalance");
    const book = new ResultBook({ contexts, meetings: () => [m], clock, windowHours: 24, poolOf: () => pool });
    // Not read yet in this process: nothing is scored, and no other pool's context is loaded for it.
    assert.deepEqual(await book.scored("V", null), []);
    assert.deepEqual(asked, []);
    pool = "jup-pool";
    assert.equal((await book.scored("V", null)).length, 1);
    assert.deepEqual(asked, ["jup-pool"]);
  });

  it("scores in order: a later action waits while an earlier one's data is short, so neither is lost", async () => {
    const clock = fixedClock(new Date((T0 + DAY + 1) * 1000).toISOString());
    // The JitoSOL ratio lags: its last point is before the stake's window ends.
    const lagging = context();
    const points = [
      { t: T0 - DAY, ratio: 1.2 },
      { t: T0 + DAY - 7_200, ratio: 1.21 },
    ];
    let ctx: ScoringContext = { ...lagging, lst: { data: { points, last: points[1] } } } as unknown as ScoringContext;
    const contexts = new ScoringContexts(async () => ctx, { ttlMs: 0 });
    const stake = { ...meeting({ kind: "stake", sol: 1 }, "lst"), id: "m-stake" };
    stake.endedAt = new Date((T0 - 3_600) * 1000).toISOString();
    const swap = meeting({ kind: "swap", side: "sell_sol", amountUsd: 100 }, "rebalance");
    const book = new ResultBook({ contexts, meetings: () => [swap, stake], clock, windowHours: 24 });
    // The swap's data is there, but it is not taken before the stake: the scorer would read past the stake.
    assert.deepEqual(await book.scored("V", null), []);
    ctx = context();
    const results = await book.scored("V", null);
    assert.deepEqual(
      results.map((r) => r.job),
      ["lst", "rebalance"],
    );
  });

  it("scores only executed LP moves, swaps and stakes", () => {
    const hedge = meeting({ kind: "hedge_resize", fromSol: 0, toSol: 1, trigger: "drift" }, "hedge");
    assert.equal(scoreDecision(context(), hedge, only(hedge), WINDOW_MS), null);
  });
});
