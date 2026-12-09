import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "./app.ts";
import { MeetingBusyError } from "./council.ts";
import type { DepositReader } from "./deposits.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { type GoalStatus, GoalWatch, goalStatusOf } from "./goal.ts";
import { vsHoldOf } from "./ledger.ts";
import type { VaultState } from "./ports.ts";
import { setup } from "./test-helpers.ts";
import type { Job, JobDecision, MeetingRecord, ScoredResult } from "./types.ts";

const VAULT = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";

const decision = (m: MeetingRecord, job: Job): JobDecision => {
  const d = m.decisions.find((x) => x.job === job);
  if (!d) throw new Error(`no ${job} decision`);
  return d;
};

/** A meeting record with only the snapshot the ledger reads. */
const snapshot = (state: VaultState) => ({ state }) as unknown as MeetingRecord;
const USDC = demoVault().mints.usdc;

describe("goal status", () => {
  it("is ok, near from 80% of the limit and over at the limit", () => {
    assert.equal(goalStatusOf(0.01, -0.03)?.state, "ok");
    assert.equal(goalStatusOf(-0.023, -0.03)?.state, "ok");
    assert.equal(goalStatusOf(-0.025, -0.03)?.state, "near");
    assert.equal(goalStatusOf(-0.03, -0.03)?.state, "over");
    assert.equal(goalStatusOf(0.01, -0.03)?.used, 0);
    assert.equal(goalStatusOf(-0.01, 0), null, "no limit, no status");
  });
});

describe("vs. just holding with deposits", () => {
  const first = { ...demoVault(), price: 140, valueUsd: 1000, readAt: "2026-12-09T01:00:00.000Z" };

  it("does not count a deposit as a gain, nor a withdrawal as a loss", () => {
    const doubled = { ...first, valueUsd: 2000, readAt: "2026-12-09T03:00:00.000Z" };
    const deposit = [{ at: "2026-12-09T02:00:00.000Z", usd: 1000 }];
    assert.ok(Math.abs((vsHoldOf([snapshot(first)], doubled) ?? Number.NaN) - 1) < 1e-12, "without the flow: +100%");
    assert.ok(Math.abs(vsHoldOf([snapshot(first)], doubled, deposit) ?? Number.NaN) < 1e-12);
    const halved = { ...first, valueUsd: 500, readAt: "2026-12-09T03:00:00.000Z" };
    const withdrawal = [{ at: "2026-12-09T02:00:00.000Z", usd: -500 }];
    assert.ok(Math.abs(vsHoldOf([snapshot(first)], halved, withdrawal) ?? Number.NaN) < 1e-12);
  });

  it("chains the vault's change around a flow between meetings, and leaves out flows before the first point", () => {
    // +10% before a $1000 deposit, then flat: the vault is 10% ahead of holding (the price did not move).
    const second = { ...first, valueUsd: 1100, readAt: "2026-12-09T02:00:00.000Z" };
    const third = { ...first, valueUsd: 2100, readAt: "2026-12-09T04:00:00.000Z" };
    const flows = [
      { at: "2026-12-09T00:30:00.000Z", usd: 1000 },
      { at: "2026-12-09T03:00:00.000Z", usd: 1000 },
    ];
    const got = vsHoldOf([snapshot(first), snapshot(second)], third, flows) ?? Number.NaN;
    assert.ok(Math.abs(got - 0.1) < 1e-12, `${got}`);
  });

  it("takes the chain's deposits out on the vault page, and is not known before they are read", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const start = { ...demoVault(), address: VAULT, provider: "solana" as const, price: 140, valueUsd: 1000 };
    let flows: ReturnType<DepositReader["flows"]> = null;
    const deposits: DepositReader = {
      flows: () => flows,
      refresh: async () => {},
      decimals: (mint) => (mint === USDC ? 6 : 9),
    };
    const demo = new FakeData(clock);
    const agent = new Agent({
      data: demo,
      stakePool: demo,
      // Now: $1000 more USDC came in, and nothing else changed.
      program: new FakeProgram(clock, [{ ...start, valueUsd: 2000, goal: { maxBehindHold: -0.03, vsHold: 0.007 } }]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [VAULT],
      deposits,
    });
    const record = await agent.council.meet(VAULT, { reason: "owner", detail: "test" });
    const stored = agent.store.meeting(record.id);
    if (stored) stored.state = { ...start, readAt: "2026-12-09T01:00:00.000Z" };
    assert.equal((await agent.vaultView(VAULT)).goal.vsHold, 0.007, "flows not read: the adapter's figure");
    flows = [{ at: "2026-12-09T02:00:00.000Z", mint: USDC, amount: 1_000_000_000n }];
    assert.ok(Math.abs((await agent.vaultView(VAULT)).goal.vsHold) < 1e-12);
  });

  it("keeps a demo vault's scripted figure, as it keeps its deposit", async () => {
    const t = setup();
    for (const price of [140, 150]) {
      const record = await t.meet();
      const stored = t.agent.store.meeting(record.id);
      if (stored) stored.state = { ...t.vault(), price, readAt: `2026-12-08T1${price === 140 ? 1 : 2}:00:00.000Z` };
    }
    assert.equal((await t.agent.vaultView(DEMO_VAULT)).goal.vsHold, 0.004);
  });
});

describe("council at the goal limit", () => {
  const at = (vsHold: number) => (): GoalStatus | null => goalStatusOf(vsHold, -0.03);

  it("asks the owner for every on-chain move, keeps the paper hedge and tells why", async () => {
    const t = setup();
    t.agent.goalOf = at(-0.031);
    const m = await t.meet();
    for (const job of ["lp", "lst"] as const) {
      const d = decision(m, job);
      assert.equal(d.outcome.status, "needs-signature", job);
      assert.ok(d.outcome.status === "needs-signature" && d.outcome.reason === "GoalLimit", job);
    }
    assert.equal(decision(m, "hedge").outcome.status, "executed");
    assert.ok(
      t.program.sent.every((s) => s.tx.signer !== "agent" || s.tx.action.kind === "set_tier"),
      "nothing sent alone with the agent key",
    );
    const requests = t.agent.store.signaturesOf(DEMO_VAULT);
    assert.deepEqual(
      requests.map((r) => [r.job, r.reason]),
      [
        ["lp", "GoalLimit"],
        ["lst", "GoalLimit"],
      ],
    );
    assert.ok(m.facts.some((f) => f.label === "Vault vs. just holding" && f.value === -0.031));
    assert.ok(m.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.03));
    assert.ok(m.turns.some((x) => x.agent === "nyx" && /At the −3% limit against just holding/.test(x.text)));
  });

  it("raises no tier at the limit, and the results raise it at the next meeting under it", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 1, cap: 2 };
    t.data.scoredQueue = [0.001, 0.002, -0.0005, 0.0007, 0.0004].map(
      (v, i): ScoredResult => ({
        vault: DEMO_VAULT,
        meeting: `prev-${i}`,
        job: "rebalance",
        vsBaseline: v,
        source: "devnet",
        at: `2026-12-08T0${i}:30:00.000Z`,
      }),
    );
    t.agent.goalOf = at(-0.03);
    const held = await t.meet();
    assert.equal(held.tierChanges.length, 0);
    assert.equal(t.vault().tiers.rebalance.tier, 1);
    t.agent.goalOf = at(-0.01);
    t.clock.advance(60);
    const next = await t.meet();
    assert.deepEqual(
      next.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["rebalance", 1, 2]],
    );
  });

  it("near the limit, Nyx warns and the moves still go alone", async () => {
    const t = setup();
    t.agent.goalOf = at(-0.025);
    const m = await t.meet();
    assert.equal(decision(m, "lp").outcome.status, "executed");
    assert.ok(
      m.turns.some(
        (x) => x.agent === "nyx" && /Careful, goal: 2\.50% behind holding, 83% of the −3% limit/.test(x.text),
      ),
    );
  });
});

describe("goal watch", () => {
  it("wakes once on each crossing, and again only after the loss dropped back", async () => {
    const figures = [-0.01, -0.025, -0.026, -0.031, -0.032, -0.025, -0.031, null];
    let i = 0;
    const woke: string[] = [];
    const watch = new GoalWatch({
      vaults: () => [VAULT],
      status: async () => {
        const v = figures[i++];
        return v === null || v === undefined ? null : goalStatusOf(v, -0.03);
      },
      meet: async (_vault, wake) => {
        woke.push(wake.detail);
        return {} as MeetingRecord;
      },
    });
    for (let n = 0; n < figures.length; n++) await watch.check();
    assert.deepEqual(woke, [
      "goal: 2.50% behind holding, 83% of the −3% limit",
      "goal: 3.10% behind holding, 103% of the −3% limit",
      "goal: 3.10% behind holding, 103% of the −3% limit",
    ]);
  });

  it("tries again after a failed meeting, not after a busy one", async () => {
    const outcomes: (Error | null)[] = [new Error("rpc down"), null, new MeetingBusyError("running")];
    let calls = 0;
    const watch = new GoalWatch({
      vaults: () => ["A", "B"],
      status: async () => goalStatusOf(-0.031, -0.03),
      meet: async () => {
        const outcome = outcomes[calls++];
        if (outcome) throw outcome;
        return {} as MeetingRecord;
      },
    });
    assert.deepEqual(await watch.check(), ["B"], "A failed, B met");
    // A again (busy this time: the running meeting applies the rule); B is already over.
    assert.deepEqual(await watch.check(), []);
    assert.equal(calls, 3);
    assert.deepEqual(await watch.check(), []);
    assert.equal(calls, 3);
  });
});
