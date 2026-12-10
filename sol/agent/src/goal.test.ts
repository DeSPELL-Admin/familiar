import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "./app.ts";
import { MeetingBusyError } from "./council.ts";
import type { DepositReader, Flow } from "./deposits.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { type GoalReading, goalStatusOf, parseOwnerGoal } from "./goal.ts";
import { GoalWatch } from "./goal-watch.ts";
import { NOT_TWO_POINTS, vsHoldOf } from "./ledger.ts";
import type { VaultState } from "./ports.ts";
import { AgentStore } from "./store.ts";
import { START, setup } from "./test-helpers.ts";
import type { Job, JobDecision, MeetingRecord, ScoredResult } from "./types.ts";

const VAULT = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";
const USDC = demoVault().mints.usdc;
const SOL = demoVault().mints.sol;
/** All USDC: a start SOL share of 0, so vs. holding is the vault's own change. */
const CASH = { lpSol: 0, usdc: 0, jitoSol: 0, jitoSolInSol: 0, idleSol: 0 };

const decision = (m: MeetingRecord, job: Job): JobDecision => {
  const d = m.decisions.find((x) => x.job === job);
  if (!d) throw new Error(`no ${job} decision`);
  return d;
};

/** A meeting record with only the snapshot the ledger reads. */
const snapshot = (state: VaultState) => ({ state }) as unknown as MeetingRecord;
const near0 = (x: number | null | undefined) => x !== null && x !== undefined && Math.abs(x) < 1e-12;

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
  const at = (iso: string, valueUsd: number) => ({ ...first, valueUsd, readAt: iso });

  it("does not count a deposit as a gain, nor a withdrawal as a loss", () => {
    const doubled = at("2026-12-09T03:00:00.000Z", 2000);
    const deposit = [{ at: "2026-12-09T02:00:00.000Z", usd: 1000 }];
    assert.ok(Math.abs((vsHoldOf([snapshot(first)], doubled).value ?? Number.NaN) - 1) < 1e-12, "without it: +100%");
    assert.ok(near0(vsHoldOf([snapshot(first)], doubled, deposit).value));
    const withdrawal = [{ at: "2026-12-09T02:00:00.000Z", usd: -500 }];
    assert.ok(near0(vsHoldOf([snapshot(first)], at("2026-12-09T03:00:00.000Z", 500), withdrawal).value));
  });

  it("chains the vault's change around a flow, leaving out flows before the first point even if not valued", () => {
    // +10% before a $1000 deposit, then flat: 10% ahead of holding (the price did not move).
    const flows = [
      { at: "2026-12-09T00:30:00.000Z", usd: null },
      { at: "2026-12-09T03:00:00.000Z", usd: 1000 },
    ];
    const got = vsHoldOf(
      [snapshot(first), snapshot(at("2026-12-09T02:00:00.000Z", 1100))],
      at("2026-12-09T04:00:00.000Z", 2100),
      flows,
    );
    assert.ok(Math.abs((got.value ?? Number.NaN) - 0.1) < 1e-12, JSON.stringify(got));
    const unvalued = vsHoldOf([snapshot(first)], at("2026-12-09T04:00:00.000Z", 2100), [
      { at: "2026-12-09T03:00:00.000Z", usd: null },
    ]);
    assert.deepEqual(unvalued, { value: null, why: "a deposit or withdrawal it cannot value" });
  });

  it("weighs a flow by the share of its stretch it was in the vault (Modified Dietz)", () => {
    // $9000 in six minutes into an hour, then 1% lost on everything: about 1.1% behind, not the 10% that taking the
    // deposit out at the end would show.
    const got = vsHoldOf(
      [snapshot({ ...first, readAt: "2026-12-09T00:00:00.000Z" })],
      at("2026-12-09T01:00:00.000Z", 9900),
      [{ at: "2026-12-09T00:06:00.000Z", usd: 9000 }],
    );
    assert.ok(Math.abs((got.value ?? Number.NaN) - (9000 / 9100 - 1)) < 1e-12, JSON.stringify(got));
  });

  it("leaves out a read that may or may not hold a flow, and never gives a figure from a negative stretch", () => {
    // A $1500 deposit at 02:00:09; a lagging node's read half a second later still shows $1000.
    const flow = [{ at: "2026-12-09T02:00:09.000Z", usd: 1500 }];
    const lagging = at("2026-12-09T02:00:09.500Z", 1000);
    const got = vsHoldOf([snapshot(first), snapshot(lagging)], at("2026-12-09T03:00:00.000Z", 2500), flow);
    assert.ok(near0(got.value), JSON.stringify(got));
    // A flow placed in a stretch whose end did not hold it: no figure rather than a stretch below −100%.
    const misplaced = vsHoldOf([snapshot(first)], at("2026-12-09T03:00:00.000Z", 1000), [
      { at: "2026-12-09T02:00:00.000Z", usd: 2500 },
    ]);
    assert.equal(misplaced.value, null);
    assert.equal(vsHoldOf([snapshot(first)], null).why, NOT_TWO_POINTS);
  });
});

describe("the vault page's goal with the chain's flow reader", () => {
  function chainAgent(now: () => VaultState, reader: DepositReader) {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const data = new FakeData(clock);
    const program = new FakeProgram(clock, [now()]);
    const agent = new Agent({
      data,
      stakePool: data,
      program,
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [VAULT],
      deposits: reader,
    });
    return { agent, program, clock };
  }
  const start = {
    ...demoVault(),
    address: VAULT,
    provider: "solana" as const,
    price: 140,
    valueUsd: 2000,
    holdings: { ...CASH, usdc: 2000 },
    goal: { maxBehindHold: -0.03, vsHold: 0.007 },
  };
  async function firstMeeting(agent: Agent) {
    const record = await agent.council.meet(VAULT, { reason: "owner", detail: "test" });
    const stored = agent.store.meeting(record.id);
    if (stored) stored.state = { ...start, readAt: "2026-12-09T01:00:00.000Z" };
  }

  it("does not read a withdrawal the reader has not seen yet as a loss", async () => {
    let flows: Flow[] = [];
    let through = "2026-12-09T02:00:00.000Z";
    const reader: DepositReader = {
      flows: () => flows,
      through: () => through,
      refresh: async () => {},
      decimals: (mint) => (mint === USDC ? 6 : 9),
    };
    // Now: the owner took $1000 out at 02:30; the reader listed through 02:00 only.
    const { agent, program } = chainAgent(() => ({ ...start, valueUsd: 1000 }), reader);
    await firstMeeting(agent);
    const before = agent.goalOf(await program.read(VAULT));
    assert.equal(before.status, null, "no read the flows are complete through after the first meeting");
    assert.equal((await agent.vaultView(VAULT)).goal.vsHold, null, "not known meanwhile, not the adapter's figure");
    flows = [{ at: "2026-12-09T02:30:00.000Z", mint: USDC, amount: -1_000_000_000n }];
    through = "2026-12-09T03:00:00.000Z";
    const after = agent.goalOf(await program.read(VAULT));
    assert.ok(near0(after.status?.vsHold), JSON.stringify(after));
  });

  it("keeps the read the flows are complete through, however many reads came since", async () => {
    const reader: DepositReader = {
      flows: () => [],
      through: () => "2026-12-09T02:00:00.000Z",
      refresh: async () => {},
      decimals: () => 6,
    };
    // At 01:30 the vault had lost 4%; the reader is complete through 02:00 and the page then read it ten more times.
    const { agent } = chainAgent(() => ({ ...start, valueUsd: 1920 }), reader);
    await firstMeeting(agent);
    agent.goalOf({ ...start, valueUsd: 1920, readAt: "2026-12-09T01:30:00.000Z" });
    let last: GoalReading | null = null;
    for (let i = 0; i < 10; i++) {
      last = agent.goalOf({
        ...start,
        valueUsd: 1920,
        readAt: `2026-12-09T02:${String(10 + i).padStart(2, "0")}:00.000Z`,
      });
    }
    assert.equal(last?.status?.state, "over", JSON.stringify(last));
    assert.ok(Math.abs((last?.status?.vsHold ?? Number.NaN) + 0.04) < 1e-12);
  });

  it("values a deposit after the last meeting at the latest read's price", async () => {
    // 10 SOL deposited at 02:30 when SOL is $130 (the meeting saw $140): worth $1300, not $1400.
    const reader: DepositReader = {
      flows: () => [{ at: "2026-12-09T02:30:00.000Z", mint: SOL, amount: 10_000_000_000n }],
      through: () => "2026-12-09T03:00:00.000Z",
      refresh: async () => {},
      decimals: () => 9,
    };
    const now = () => ({ ...start, price: 130, valueUsd: 3300, holdings: { ...CASH, usdc: 2000, idleSol: 10 } });
    const { agent, program } = chainAgent(now, reader);
    await firstMeeting(agent);
    // A read near the deposit (its price), then the read now.
    agent.goalOf({ ...now(), readAt: "2026-12-09T02:31:30.000Z" });
    const got = agent.goalOf(await program.read(VAULT));
    assert.ok(near0(got.status?.vsHold), JSON.stringify(got));
  });

  it("gives the Track record the same figure: a withdrawal is no loss there either (DES-1029)", async () => {
    let through = "2026-12-09T02:00:00.000Z";
    const reader: DepositReader = {
      flows: () => [{ at: "2026-12-09T02:30:00.000Z", mint: USDC, amount: -1_000_000_000n }],
      through: () => through,
      refresh: async () => {},
      decimals: (mint) => (mint === USDC ? 6 : 9),
    };
    // The owner took $1000 out of $2000 at 02:30.
    const { agent, program } = chainAgent(
      () => ({ ...start, valueUsd: 1000, holdings: { ...CASH, usdc: 1000 } }),
      reader,
    );
    await firstMeeting(agent);
    const gapOf = async () => {
      const l = (await agent.record(VAULT)).ledger;
      const s = l?.series?.data;
      if (!s) return null;
      const v = s.vaultUsd;
      return (
        (v.at(-1) as number) / (v[0] as number) -
        1 -
        s.startSolShare * ((s.price.at(-1) as number) / (s.price[0] as number) - 1)
      );
    };
    // Not listed through the read yet: the history ends where the flows are known, so the withdrawal is not in it.
    assert.equal(await gapOf(), null, "only the first meeting is known through the listing");
    through = "2026-12-09T03:00:00.000Z";
    const card = agent.goalOf(await program.read(VAULT)).status?.vsHold;
    const record = await gapOf();
    assert.ok(near0(card), String(card));
    assert.ok(near0(record), String(record));
    // The vault can't be read now (an RPC outage): the flows are still taken out, against the latest known read.
    program.read = async () => {
      throw new Error("RPC down");
    };
    const offline = await gapOf();
    assert.ok(near0(offline), String(offline));
  });

  it("lets the Track record opened on its own end at the read it took once the flows are read through it", async () => {
    let through = "2026-12-09T02:00:00.000Z";
    const reader: DepositReader = {
      flows: () => [{ at: "2026-12-09T02:30:00.000Z", mint: USDC, amount: -1_000_000_000n }],
      through: () => through,
      refresh: async () => {},
      decimals: (mint) => (mint === USDC ? 6 : 9),
    };
    const { agent, program } = chainAgent(
      () => ({ ...start, valueUsd: 1000, holdings: { ...CASH, usdc: 1000 } }),
      reader,
    );
    await firstMeeting(agent);
    // The page reads the vault now (03:00), newer than the listing: the record ends at the first meeting.
    assert.equal((await agent.record(VAULT)).ledger?.series, null);
    // The listing catches up, and the next visit can't read the vault: it ends at the read the first visit took.
    through = "2026-12-09T03:00:00.000Z";
    program.read = async () => {
      throw new Error("RPC down");
    };
    const v = (await agent.record(VAULT)).ledger?.series?.data.vaultUsd ?? [];
    assert.ok(v.length >= 2, String(v));
    assert.ok(Math.abs((v.at(-1) as number) / (v[0] as number) - 1) < 0.001, String(v));
  });

  it("is not known before the flows are read", async () => {
    const reader: DepositReader = {
      flows: () => null,
      through: () => null,
      refresh: async () => {},
      decimals: () => 9,
    };
    const { agent, program } = chainAgent(() => ({ ...start, valueUsd: 1900 }), reader);
    await firstMeeting(agent);
    assert.deepEqual(agent.goalOf(await program.read(VAULT)), {
      status: null,
      why: "the vault's deposits and withdrawals are not read yet",
    });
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
  const at = (vsHold: number) => (): GoalReading => ({
    status: goalStatusOf(vsHold, -0.03) as NonNullable<GoalReading["status"]>,
    why: null,
  });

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
    assert.deepEqual(
      t.agent.store.signaturesOf(DEMO_VAULT).map((r) => [r.job, r.reason]),
      [
        ["lp", "GoalLimit"],
        ["lst", "GoalLimit"],
      ],
    );
    assert.ok(m.facts.some((f) => f.label === "Vault vs. just holding" && f.value === -0.031));
    assert.ok(m.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.03));
    assert.ok(m.turns.some((x) => x.agent === "nyx" && /At the −3% limit against just holding/.test(x.text)));
  });

  it("shows a job in its wait as waiting, not as a request, at the limit", async () => {
    const t = setup();
    t.vault().lastActionAt.lp = START;
    t.agent.goalOf = at(-0.031);
    const m = await t.meet();
    assert.equal(decision(m, "lp").outcome.status, "waiting");
    assert.ok(t.agent.store.signaturesOf(DEMO_VAULT).every((r) => r.job !== "lp"));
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

  it("says when the goal cannot be measured, but not for a new vault", async () => {
    const t = setup();
    t.agent.goalOf = () => ({ status: null, why: "the vault's deposits and withdrawals are not read yet" });
    const m = await t.meet();
    assert.ok(
      m.turns.some((x) => x.agent === "nyx" && /^Not measured against just holding \(the vault's/.test(x.text)),
    );
    t.agent.goalOf = () => ({ status: null, why: NOT_TWO_POINTS });
    t.clock.advance(60);
    const fresh = await t.meet();
    assert.ok(fresh.turns.every((x) => !/Not measured/.test(x.text)));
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
      meet: async (_vault: string, wake: { detail: string }) => {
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

  it("tries again after a failed or busy meeting, and not once one was held", async () => {
    const outcomes: (Error | null)[] = [new Error("rpc down"), null, new MeetingBusyError("running"), null];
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
    assert.deepEqual(await watch.check(), [], "A busy: the running meeting may have read it before the crossing");
    assert.deepEqual(await watch.check(), ["A"]);
    assert.deepEqual(await watch.check(), []);
    assert.equal(calls, 4);
  });
});

describe("the owner's goal (DES-1000)", () => {
  const AT = "2026-12-09T17:00:00.000Z";

  it("takes only the new-vault flow's choices", () => {
    assert.deepEqual(parseOwnerGoal({ maxBehindHold: -0.05, move: "calm", end: "usd" }, AT), {
      goal: { maxBehindHold: -0.05, move: "calm", end: "usd", setAt: AT },
      error: null,
    });
    for (const body of [
      { maxBehindHold: -0.02, move: "normal", end: "any" },
      { maxBehindHold: 0.03, move: "normal", end: "any" },
      { maxBehindHold: "-0.03", move: "normal", end: "any" },
      { maxBehindHold: -0.03, move: "fast", end: "any" },
      { maxBehindHold: -0.03, move: "normal" },
    ]) {
      const parsed = parseOwnerGoal(body, AT);
      assert.equal(parsed.goal, null, JSON.stringify(body));
      assert.match(parsed.error ?? "", /must be one of/);
    }
  });

  it("meets at the owner's limit: −1% asks the owner where the default −3% goes alone", async () => {
    const t = setup();
    t.vault().goal.vsHold = -0.012; // 40% of −3%, past −1%
    const before = await t.agent.vaultView(DEMO_VAULT);
    assert.deepEqual([before.goal.maxBehindHold, before.goal.source, before.goal.chosen], [-0.03, "default", null]);
    const alone = await t.meet();
    assert.equal(decision(alone, "lp").outcome.status, "executed");

    const saved = await t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.01, move: "normal", end: "base" });
    assert.equal(saved.error, null);
    assert.deepEqual(
      [saved.goal?.maxBehindHold, saved.goal?.source, saved.goal?.chosen?.end],
      [-0.01, "owner", "base"],
    );
    t.clock.advance(20 * 60);
    const m = await t.meet();
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "GoalLimit", JSON.stringify(lp.outcome));
    assert.ok(m.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.01));
    assert.ok(m.turns.some((x) => x.agent === "nyx" && /At the −1% limit against just holding/.test(x.text)));
    assert.equal((await t.agent.goalStatus(DEMO_VAULT))?.state, "over");
  });

  it("meets at the owner's limit: −5% goes alone where the default −3% would ask the owner", async () => {
    const t = setup();
    t.vault().goal.vsHold = -0.035;
    assert.equal((await t.agent.goalStatus(DEMO_VAULT))?.state, "over");
    await t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.05, move: "calm", end: "any" });
    assert.equal((await t.agent.goalStatus(DEMO_VAULT))?.state, "ok"); // 70% of −5%
    const m = await t.meet();
    assert.equal(decision(m, "lp").outcome.status, "executed");
    assert.ok(m.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.05));
  });

  it("does not take a body that is not a goal, and keeps the one saved", async () => {
    const t = setup();
    await t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.01, move: "normal", end: "any" });
    const bad = await t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.5, move: "normal", end: "any" });
    assert.equal(bad.goal, null);
    assert.equal(t.agent.store.goals.get(DEMO_VAULT)?.maxBehindHold, -0.01);
  });

  it("saves a goal during a meeting (it meets at the limit it started with) and when the vault read fails", async () => {
    const t = setup();
    t.vault().goal.vsHold = -0.012;
    // Saved the moment the meeting has read its limit.
    const goalOf = t.agent.goalOf.bind(t.agent);
    let saving: ReturnType<typeof t.agent.setGoal> | null = null;
    t.agent.goalOf = (vault) => {
      const reading = goalOf(vault);
      saving ??= t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.01, move: "normal", end: "any" });
      return reading;
    };
    const during = await t.meet();
    assert.equal((await (saving as ReturnType<typeof t.agent.setGoal> | null))?.goal?.maxBehindHold, -0.01);
    t.agent.goalOf = goalOf;
    assert.ok(during.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.03));
    t.clock.advance(20 * 60);
    const next = await t.meet();
    assert.ok(next.facts.some((f) => f.label === "Goal limit behind holding" && f.value === -0.01));

    t.program.read = async () => {
      throw new Error("RPC down");
    };
    const blind = await t.agent.setGoal(DEMO_VAULT, { maxBehindHold: -0.05, move: "calm", end: "usd" });
    assert.deepEqual(
      [blind.goal?.maxBehindHold, blind.goal?.vsHold, blind.goal?.source, blind.goal?.chosen?.end],
      [-0.05, null, "owner", "usd"],
    );
    assert.equal(t.agent.store.goals.get(DEMO_VAULT)?.maxBehindHold, -0.05);
  });

  it("leaves out a saved goal that is not one of the flow's choices", () => {
    const store = new AgentStore();
    const saved = JSON.parse(JSON.stringify(store.dump()));
    saved.goals = [
      ["Bad", { maxBehindHold: 0, move: "normal", end: "any", setAt: AT }],
      ["Null", null],
      null,
      ["Good", { maxBehindHold: -0.01, move: "normal", end: "any", setAt: AT }],
    ];
    const back = new AgentStore();
    back.restore(saved);
    assert.deepEqual([...back.goals.keys()], ["Good"]);
  });

  it("keeps the goal across a restart, and reads a state file from before it", () => {
    const store = new AgentStore();
    store.goals.set(DEMO_VAULT, { maxBehindHold: -0.05, move: "calm", end: "usd", setAt: AT });
    const saved = JSON.parse(JSON.stringify(store.dump()));
    const back = new AgentStore();
    back.restore(saved);
    assert.deepEqual(back.goals.get(DEMO_VAULT), { maxBehindHold: -0.05, move: "calm", end: "usd", setAt: AT });
    const { goals: _, ...older } = saved;
    const old = new AgentStore();
    old.restore(older);
    assert.equal(old.goals.size, 0);
  });
});
