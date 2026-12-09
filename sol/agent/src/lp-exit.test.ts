/**
 * Leaving the pool and coming back (DES-991): when no range earns more fees than its LVR the council may close the
 * position and keep its tokens idle; while out, it reopens from idle once a range clears its bar over staying out.
 * One margin both ways keeps a vault from going in and out on noise.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type FlowBar,
  liquidityForAmounts,
  marketStats,
  overlap,
  poolShare,
  positionAmounts,
  positionValue,
  priceToTick,
  type ScoringContext,
  tickToPrice,
} from "@familiar/sol-data";
import { cite, DEMO_VAULT, demoModel, demoVault } from "./fake.ts";
import { type GoalReading, goalStatusOf } from "./goal.ts";
import { checkLimits } from "./jobs.ts";
import { type ModelRequest, ScriptedModel } from "./model.ts";
import type { RangeCandidate, VaultState } from "./ports.ts";
import { scoreDecision } from "./results.ts";
import {
  agentReopenLiquidity,
  ENTER_LABEL,
  EXIT_LABEL,
  moveEconomics,
  NO_SWAP_REOPEN,
  OUT_LABEL,
  OWNER_REOPEN,
  positionOf,
  REENTER_SHARE_SLACK,
  reentryShare,
  ScoringContexts,
} from "./scoring.ts";
import { setup } from "./test-helpers.ts";
import type { JobChoice, JobDecision, MeetingRecord } from "./types.ts";

const SPACING = 64;
const T0 = Date.parse("2026-12-08T12:00:00.000Z") / 1000;
const DAY = 86_400;

function aligned(price: number, lowerTick = Math.floor(priceToTick(140) / SPACING) * SPACING - 640): VaultState {
  const v = demoVault();
  return { ...v, price, range: { lower: tickToPrice(lowerTick), upper: tickToPrice(lowerTick + 1280) } };
}

/** The vault after the agent closed its position: every token idle, the last range kept. */
function closed(v: VaultState, budgetUsd = 0): VaultState {
  const h = v.holdings;
  return {
    ...v,
    positionOpen: false,
    moveBudgetUsd: budgetUsd,
    holdings: { ...h, idleSol: h.idleSol + h.lpSol, lpSol: 0, lpUsdc: 0 },
  };
}

function context(end: number): ScoringContext {
  const bars: FlowBar[] = [];
  for (let t = T0 - 30 * DAY, i = 0; t < T0 + DAY; t += 900, i++) {
    const close = t < T0 - DAY ? 140 * (1 + 0.02 * Math.sin(i / 7)) : end;
    bars.push({ t, seconds: 900, low: close * 0.998, high: close * 1.002, close, volumeUsd: 400_000 });
  }
  const sourced = { source: "mainnet-data", provider: "coingecko", tool: "t", plan: "keyless", cached: false };
  return {
    market: { bars, stats: marketStats(bars), reference: end },
    ohlcv: { ...sourced, fetchedAt: "2026-12-08T12:00:00.000Z" },
    reference: { ...sourced, fetchedAt: "2026-12-08T12:00:00.000Z" },
    params: {
      feeRate: 0.0004,
      ourFeeRate: 0.002,
      tickSpacing: SPACING,
      activeLiquidity: 2_000_000,
      networkCostUsd: 0.0028,
      horizonHours: 24,
    },
  } as unknown as ScoringContext;
}

const contexts = (ctx: ScoringContext) => new ScoringContexts(async () => ctx, { ttlMs: 0 });

describe("move_economics: leaving and coming back", () => {
  it("offers leaving an open position: no fees, no LVR, the network fee, and the LP value it closes", async () => {
    const v = aligned(140);
    const answer = await moveEconomics(contexts(context(140)), v);
    const exit = answer.data.find((c) => c.id === "exit");
    assert.ok(exit);
    assert.equal(exit.label, EXIT_LABEL);
    assert.deepEqual([exit.feeUsd, exit.lvrUsd, exit.costUsd, exit.swapUsd], [0, 0, 0.0028, 0]);
    const lp = positionOf(v).lp;
    assert.equal(exit.movedUsd, lp.amountA * v.price + lp.amountB);
    assert.deepEqual({ lower: exit.lower, upper: exit.upper }, v.range);
  });

  it("while out, scores staying out against a range of the last width centered on the price, from idle", async () => {
    const v = closed(aligned(140), 100);
    const answer = await moveEconomics(contexts(context(140)), v);
    assert.deepEqual(
      answer.data.map((c) => c.id),
      ["hold", "enter"],
    );
    const [out, enter] = answer.data as [RangeCandidate, RangeCandidate];
    assert.equal(out.label, OUT_LABEL);
    assert.deepEqual([out.feeUsd, out.lvrUsd], [0, 0]);
    assert.equal(enter.label, ENTER_LABEL);
    assert.equal(enter.swap, false);
    assert.ok(enter.lower < v.price && v.price < enter.upper, "centered on the price");
    const width = Math.round(priceToTick(enter.upper) - priceToTick(enter.lower));
    assert.equal(width, 1280, "the last range's width");
    assert.ok(enter.feeUsd > 0 && enter.lvrUsd > 0);
    // What the agent may reopen alone (DES-961's adapter): its budget plus the tier's share of idle (Tier 2: 25%, with
    // 5% slack), at the smaller liquidity those tokens make at the price ±0.1%, times 0.999.
    const idle = positionOf(v).idle;
    const idleUsd = idle.amountA * v.price + idle.amountB;
    const part = Math.min(1, (100 + 0.25 * idleUsd * REENTER_SHARE_SLACK) / idleUsd);
    const put = { amountA: idle.amountA * part, amountB: idle.amountB * part };
    const at = (p: number) => liquidityForAmounts(put, p, enter.lower, enter.upper);
    const L = Math.min(at(v.price * 0.999), at(v.price * 1.001)) * 0.999;
    const lp = positionAmounts(L, v.price, enter.lower, enter.upper);
    assert.ok(Math.abs((enter.movedUsd ?? 0) - (lp.amountA * v.price + lp.amountB)) < 1e-6);
    assert.ok((enter.movedUsd ?? 0) < part * idleUsd * 0.999, "the band keeps some of the scarcer token back");
    assert.ok((enter.shiftWidths ?? 9) < 1);
  });

  it("prices an owner's reopening (Tier 0, or past the shift limit) with all of idle at 97% of its liquidity", async () => {
    const v0 = closed(aligned(140));
    const v = { ...v0, tiers: { ...v0.tiers, lp: { tier: 0 as const, cap: 2 as const } } };
    const enter = (await moveEconomics(contexts(context(140)), v)).data.find((c) => c.id === "enter");
    assert.ok(enter);
    const idle = positionOf(v).idle;
    const L = liquidityForAmounts(idle, v.price, enter.lower, enter.upper) * OWNER_REOPEN;
    const lp = positionAmounts(L, v.price, enter.lower, enter.upper);
    assert.ok(Math.abs((enter.movedUsd ?? 0) - (lp.amountA * v.price + lp.amountB)) < 1e-6);
  });

  it("prices coming back as the owner's reopening when every move waits for the owner (the goal's limit)", async () => {
    const v = closed(aligned(140), 100);
    const alone = (await moveEconomics(contexts(context(140)), v)).data.find((c) => c.id === "enter");
    const owner = (await moveEconomics(contexts(context(140)), v, { ownerSigns: true })).data.find(
      (c) => c.id === "enter",
    );
    assert.ok(alone && owner);
    const idle = positionOf(v).idle;
    const L = liquidityForAmounts(idle, v.price, owner.lower, owner.upper) * OWNER_REOPEN;
    const lp = positionAmounts(L, v.price, owner.lower, owner.upper);
    assert.ok(Math.abs((owner.movedUsd ?? 0) - (lp.amountA * v.price + lp.amountB)) < 1e-6);
    assert.notEqual(owner.movedUsd, alone.movedUsd);
  });

  it("offers no way out where the program does not say whether its position is open (no close_range there)", async () => {
    const { positionOpen: _, ...v } = aligned(140);
    const answer = await moveEconomics(contexts(context(140)), v);
    assert.equal(
      answer.data.some((c) => c.id === "exit"),
      false,
    );
  });

  it("the agent's reopening gives way to today's price less 0.5% where the band would halve it", () => {
    // A range right above the price with all SOL: at +0.1% the price is inside and SOL alone fills far less.
    const put = { amountA: 1, amountB: 0.0001 };
    const atPrice = liquidityForAmounts(put, 100, 100.01, 110);
    assert.equal(agentReopenLiquidity(put, 100, 100.01, 110), atPrice * NO_SWAP_REOPEN);
    // Centered, the band costs little: the banded figure stands.
    const mixed = { amountA: 1, amountB: 100 };
    const banded = agentReopenLiquidity(mixed, 100, 95, 105);
    assert.ok(banded < liquidityForAmounts(mixed, 100, 95, 105) * 0.999);
    assert.ok(banded > liquidityForAmounts(mixed, 100, 95, 105) * 0.5);
  });

  it("puts back the move budget plus the tier's share of idle, at most all of it", () => {
    const tiers = (tier: 0 | 1 | 2 | 3) => ({ ...demoVault().tiers, lp: { tier, cap: 3 as const } });
    assert.equal(reentryShare({ tiers: tiers(1), moveBudgetUsd: 0 }, 1000), 0.1 * REENTER_SHARE_SLACK);
    assert.equal(reentryShare({ tiers: tiers(3), moveBudgetUsd: 200 }, 1000), (200 + 500 * REENTER_SHARE_SLACK) / 1000);
    assert.equal(reentryShare({ tiers: tiers(2), moveBudgetUsd: 5000 }, 1000), 1);
    assert.equal(reentryShare({ tiers: tiers(0), moveBudgetUsd: 0 }, 1000), 0);
    assert.equal(reentryShare({ tiers: tiers(2) }, 0), 0);
  });
});

/** The demo script, citing the LP option on the table: leaving (over holding) or coming back (over staying out). */
function lpModel(label: string) {
  const demo = demoModel();
  const kitChoices = (request: ModelRequest) => {
    const properties = (request.schema as { properties: Record<string, unknown> }).properties;
    const choiceProps = (properties.choices as { properties: Record<string, { enum: string[] }> }).properties;
    return Object.fromEntries(Object.entries(choiceProps).map(([job, s]) => [job, s.enum[0] as string]));
  };
  return new ScriptedModel((request: ModelRequest) => {
    const p = request.prompt;
    if (request.agent === "lumen") {
      return { read: "range", proposed: [], statement: `It gains ${cite(p, label)}.` };
    }
    if (request.agent === "nyx") {
      const properties = (request.schema as { properties: Record<string, unknown> }).properties;
      return Object.fromEntries(
        Object.keys(properties).map((job) => [job, { verdict: "pass", statement: "Inside its tier." }]),
      );
    }
    if (request.agent === "kit") {
      return { choices: kitChoices(request), statement: `Taking it: it gains ${cite(p, label)}.` };
    }
    return demo.complete(request);
  });
}
const LEAVE = `${EXIT_LABEL}: gain over holding`;
const COME_BACK = `${ENTER_LABEL}: gain over staying out`;

/** The demo vault's candidates: keeping the range, and leaving. */
function keepOrLeave(hold: { feeUsd: number; lvrUsd: number }, more: RangeCandidate[] = []): RangeCandidate[] {
  const v = demoVault();
  return [
    { id: "hold", label: "Hold", ...v.range, ...hold, costUsd: 0, swapUsd: 0, narrower: false },
    ...more,
    {
      id: "exit",
      label: EXIT_LABEL,
      ...v.range,
      feeUsd: 0,
      lvrUsd: 0,
      costUsd: 0.003,
      swapUsd: 0,
      narrower: false,
      swap: false,
      movedUsd: 940,
    },
  ];
}

const lpOf = (m: MeetingRecord): JobDecision => {
  const d = m.decisions.find((x) => x.job === "lp");
  if (!d) throw new Error("no lp decision");
  return d;
};

describe("the council leaves the pool", () => {
  it("closes the position with the agent key when no range pays its LVR and leaving clears its bar", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    t.data.candidates = keepOrLeave({ feeUsd: 0.2, lvrUsd: 5 });
    const m = await t.meet();
    const lp = lpOf(m);
    assert.deepEqual(lp.options, ["exit"]);
    assert.deepEqual(lp.choice, { kind: "close_range", candidate: "exit" });
    assert.equal(lp.outcome.status, "executed");
    assert.equal(lp.costUsd, 0.003);
    assert.equal(lp.movedUsd, 940);
    assert.ok(t.program.sent.some((s) => s.tx.action.kind === "close_range" && s.tx.signer === "agent"));
    const v = t.vault();
    assert.equal(v.positionOpen, false);
    assert.equal(v.holdings.lpSol, 0);
    assert.ok((v.moveBudgetUsd ?? 0) > 0);
    assert.deepEqual(v.range, demoVault().range, "the last range is kept");
    // Its facts: the gain over holding and its bar, the LP value it closes; no fee or LVR rows for leaving.
    const labels = m.facts.map((f) => f.label);
    for (const what of ["gain over holding", "bar to clear", "LP value closed", "cost"]) {
      assert.ok(labels.includes(`${EXIT_LABEL}: ${what}`), what);
    }
    assert.ok(!labels.includes(`${EXIT_LABEL}: fees, 24 h`));
    // The record keeps the vault out, and the kept LVR is leaving's (none).
    assert.equal(m.state.lvr24hUsd, 0);
    assert.equal((await t.agent.vaultView(DEMO_VAULT)).positionOpen, false);
    // The hedge follows the LP's delta, like after a move.
    assert.ok(t.agent.store.lastMoveAt.get(DEMO_VAULT));
  });

  it("does not leave while some range earns more fees than its LVR", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    const v = demoVault();
    const move: RangeCandidate = {
      id: "price",
      label: "Center on price",
      lower: v.range.lower + 2,
      upper: v.range.upper + 2,
      feeUsd: 2,
      lvrUsd: 1.9,
      costUsd: 0.18,
      swapUsd: 50,
      narrower: false,
    };
    t.data.candidates = keepOrLeave({ feeUsd: 0.2, lvrUsd: 1.9 }, [move]);
    const lp = lpOf(await t.meet());
    assert.ok(!lp.options.includes("exit"), `options ${lp.options.join(", ")}`);
    assert.notEqual(lp.choice.kind, "close_range");
    assert.ok(!t.program.sent.some((x) => x.tx.action.kind === "close_range"));
  });

  it("keeps the range, and says so, while leaving does not yet clear its bar (the margin against going in and out)", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    t.data.candidates = keepOrLeave({ feeUsd: 0.9, lvrUsd: 1.0 });
    const lp = lpOf(await t.meet());
    assert.deepEqual(lp.options, ["hold"]);
    assert.deepEqual(lp.outcome, {
      status: "held",
      reason: "No range earns more fees than its LVR, but leaving the pool does not yet gain more than its bar",
    });
    assert.equal(t.vault().positionOpen, true);
  });

  it("leaving must clear twice the bar coming back clears: one margin out, one to return", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    const bar = Math.max(2 * 0.003, 0.001 * t.vault().valueUsd);
    // Keeping the range loses 1.5 bars a day: past one bar, short of two.
    t.data.candidates = keepOrLeave({ feeUsd: 0.2, lvrUsd: 0.2 + 1.5 * bar + 0.003 });
    const lp = lpOf(await t.meet());
    assert.deepEqual(lp.options, ["hold"]);
    assert.equal(lp.outcome.status, "held");
    assert.equal(t.vault().positionOpen, true);
    const m = await t.meet();
    const exitBar = m.facts.find((f) => f.label === `${EXIT_LABEL}: bar to clear`);
    assert.ok(exitBar && Math.abs(exitBar.value - 2 * bar) < 0.01, "the facts show the doubled bar");
  });

  it("still leaves with the agent key at the goal limit: it is the step that protects the vault", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    t.agent.goalOf = () => ({ status: goalStatusOf(-0.031, -0.03) as NonNullable<GoalReading["status"]>, why: null });
    t.data.candidates = keepOrLeave({ feeUsd: 0.2, lvrUsd: 5 });
    const m = await t.meet();
    assert.equal(lpOf(m).outcome.status, "executed");
    assert.ok(t.program.sent.some((s) => s.tx.action.kind === "close_range" && s.tx.signer === "agent"));
    // The other on-chain jobs still go to the owner, and Nyx does not name the LP among them.
    const lst = m.decisions.find((d) => d.job === "lst");
    assert.ok(lst?.outcome.status !== "executed");
    const said = m.turns.find((x) => x.agent === "nyx" && /every on-chain move waits for the owner/.test(x.text));
    assert.ok(said && !/\blp\b/.test(said.text), said?.text);
  });

  it("does not stake the idle SOL while out of the pool: it is what going back in puts in", async () => {
    const t = setup();
    Object.assign(t.vault(), closed(t.vault()));
    t.vault().holdings.idleSol += 5;
    t.data.lst = { ...t.data.lst, idleSol: 5, expectedIdleDays: 400 };
    const lst = (await t.meet()).decisions.find((d) => d.job === "lst");
    assert.deepEqual(lst?.options, ["hold"]);
    assert.deepEqual(lst?.outcome, {
      status: "held",
      reason: "Out of the pool: the idle SOL waits to go back in, not staked",
    });
  });

  it("asks the owner to close at LP Tier 0", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    t.vault().tiers.lp = { tier: 0, cap: 2 };
    t.data.candidates = keepOrLeave({ feeUsd: 0.2, lvrUsd: 5 });
    const lp = lpOf(await t.meet());
    assert.equal(lp.choice.kind, "close_range");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    assert.equal(t.vault().positionOpen, true, "nothing sent");
    const at0 = checkLimits({
      job: "lp",
      tier: 0,
      paused: false,
      base: 1000,
      size: 0,
      closing: true,
      readyAt: null,
      now: "2026-12-01T00:00:00Z",
    });
    assert.ok(
      !at0.ok && at0.detail === "lp Tier 0 never closes the position alone",
      "a close's own reason, not a size",
    );
  });

  it("the program refuses to close a position that is not open", async () => {
    const t = setup({ model: lpModel(LEAVE) });
    Object.assign(t.vault(), closed(t.vault()));
    const tx = await t.program.prepare(DEMO_VAULT, { kind: "close_range" }, "agent", {
      price: t.vault().price,
      at: t.clock.now(),
    });
    const sim = await t.program.simulate(tx);
    assert.ok(!sim.ok && sim.programError === "NoOpenPosition");
  });
});

describe("the vault view's position", () => {
  it("is not open for a vault with no range yet", async () => {
    const t = setup();
    t.vault().range = { lower: 0, upper: 0 };
    assert.equal((await t.agent.vaultView(DEMO_VAULT)).positionOpen, false);
  });
});

describe("the council comes back", () => {
  /** Staying out, and a way back in shifted `shift` widths from the last range. */
  function outOrEnter(v: VaultState, enter: { feeUsd: number; lvrUsd: number }, shift = 0.5): RangeCandidate[] {
    const width = v.range.upper - v.range.lower;
    return [
      { id: "hold", label: OUT_LABEL, ...v.range, feeUsd: 0, lvrUsd: 0, costUsd: 0, swapUsd: 0, narrower: false },
      {
        id: "enter",
        label: ENTER_LABEL,
        lower: v.range.lower + shift * width,
        upper: v.range.upper + shift * width,
        ...enter,
        costUsd: 0.003,
        swapUsd: 0,
        narrower: false,
        swap: false,
        movedUsd: 300,
        shiftWidths: shift,
      },
    ];
  }

  it("reopens from idle with the agent key once a range clears its bar over staying out", async () => {
    const t = setup({ model: lpModel(COME_BACK) });
    Object.assign(t.vault(), closed(t.vault(), 400));
    t.data.candidates = outOrEnter(t.vault(), { feeUsd: 6, lvrUsd: 1 });
    const m = await t.meet();
    const lp = lpOf(m);
    assert.deepEqual(lp.options, ["enter"]);
    assert.equal(lp.choice.kind === "move_range" && lp.choice.swap, false);
    assert.equal(lp.outcome.status, "executed");
    const v = t.vault();
    assert.equal(v.positionOpen, true);
    assert.ok(v.holdings.lpSol > 0);
    assert.equal(v.moveBudgetUsd, 0);
    assert.equal((await t.agent.vaultView(DEMO_VAULT)).positionOpen, true);
    assert.ok(m.facts.some((f) => f.label === `${ENTER_LABEL}: gain over staying out`));
    assert.ok(m.facts.some((f) => f.label === `${ENTER_LABEL}: LP value reopened`));
    assert.equal(m.state.positionOpen, false, "the record says the meeting began out of the pool");
  });

  it("stays out, and says so, while coming back does not clear its bar", async () => {
    const t = setup({ model: lpModel(COME_BACK) });
    Object.assign(t.vault(), closed(t.vault()));
    t.data.candidates = outOrEnter(t.vault(), { feeUsd: 1.05, lvrUsd: 1 });
    const lp = lpOf(await t.meet());
    assert.deepEqual(lp.outcome, {
      status: "held",
      reason: "Out of the pool: coming back does not gain more than its bar over staying out",
    });
  });

  it("asks the owner when the way back shifts the range past the tier's limit", async () => {
    const t = setup({ model: lpModel(COME_BACK) });
    Object.assign(t.vault(), closed(t.vault()));
    t.data.candidates = outOrEnter(t.vault(), { feeUsd: 6, lvrUsd: 1 }, 3);
    const lp = lpOf(await t.meet());
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    assert.equal(t.vault().positionOpen, false);
  });
});

describe("scoring leaving and coming back", () => {
  // The mainnet path falls 10% after the meeting: leaving keeps the LP's tokens away from the loss in range.
  const bars: FlowBar[] = [];
  for (let t = T0 - DAY; t < T0 + DAY; t += 900) {
    const close = t + 900 <= T0 ? 140 : 126;
    bars.push({ t, seconds: 900, low: close - 0.5, high: close + 0.5, close, volumeUsd: 1_000_000 });
  }
  const ctx = {
    market: { bars, stats: {}, reference: 126 },
    lst: { data: { points: [], last: null } },
    params: { feeRate: 0.0004, ourFeeRate: 0.002, activeLiquidity: 1_000_000, tickSpacing: SPACING },
  } as unknown as ScoringContext;
  const meeting = (v: VaultState, decision: JobDecision, facts: { label: string; value: number }[]) =>
    ({
      id: "m",
      vault: "V",
      endedAt: new Date(T0 * 1000).toISOString(),
      state: {
        price: v.price,
        valueUsd: v.valueUsd,
        range: v.range,
        ...(v.positionOpen === false ? { positionOpen: false } : {}),
        holdings: v.holdings,
        targetSolShare: v.targetSolShare,
        readAt: new Date(T0 * 1000).toISOString(),
      },
      facts,
      decisions: [decision],
    }) as unknown as MeetingRecord;
  const executed = (choice: JobChoice, movedUsd?: number) =>
    ({
      job: "lp",
      choice,
      ...(movedUsd === undefined ? {} : { movedUsd }),
      outcome: { status: "executed", source: "devnet", signature: "s", explorer: null },
    }) as unknown as JobDecision;

  it("scores leaving against keeping the range: the tokens held idle, less the close's fee", () => {
    const v = aligned(140);
    const d = executed({ kind: "close_range", candidate: "exit" });
    const r = scoreDecision(ctx, meeting(v, d, [{ label: `${EXIT_LABEL}: cost`, value: 0.003 }]), d, DAY * 1000);
    assert.ok(r);
    const lp = positionOf(v).lp;
    const L0 = liquidityForAmounts(lp, 140, v.range.lower, v.range.upper);
    const fees = bars
      .filter((b) => b.t >= T0 && b.t + b.seconds <= T0 + DAY)
      .reduce((s, b) => s + b.volumeUsd * overlap(b, v.range.lower, v.range.upper), 0);
    const kept = positionValue(L0, 126, v.range.lower, v.range.upper) + fees * 0.0004 * poolShare(L0, 1_000_000);
    const out = lp.amountA * 126 + lp.amountB - 0.003;
    assert.ok(Math.abs(r.vsBaseline * v.valueUsd - (out - kept)) < 1e-6);
  });

  it("scores coming back against staying out, with the part of idle that reopened", () => {
    const v = closed(aligned(140));
    const centered = { lower: 133, upper: 147 };
    const choice: JobChoice = { kind: "move_range", candidate: "enter", ...centered, widthChange: false, swap: false };
    const idle = positionOf(v).idle;
    const idleUsd = idle.amountA * 140 + idle.amountB;
    const d = executed(choice, idleUsd * 0.2);
    const r = scoreDecision(ctx, meeting(v, d, [{ label: `${ENTER_LABEL}: cost`, value: 0.003 }]), d, DAY * 1000);
    assert.ok(r);
    // A falling price: a position taking SOL as it falls does worse than idle tokens, by less than the part put in.
    assert.ok(r.vsBaseline < 0);
    assert.ok(-r.vsBaseline * v.valueUsd < idleUsd * 0.2 * 0.1);
  });
});
