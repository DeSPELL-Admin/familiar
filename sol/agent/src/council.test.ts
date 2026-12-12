import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_VAULT, demoModel, demoSignals, FakeData, flatRatios } from "./fake.ts";
import { recordHash } from "./memo.ts";
import { ScriptedModel } from "./model.ts";
import type { HedgePaper } from "./ports.ts";
import { setup } from "./test-helpers.ts";
import type { Job, JobDecision, MeetingRecord, ScoredResult, Tier } from "./types.ts";

const decision = (m: MeetingRecord, job: Job): JobDecision => {
  const d = m.decisions.find((x) => x.job === job);
  if (!d) throw new Error(`no ${job} decision`);
  return d;
};

describe("council meeting #14 (SPEC numbers)", () => {
  it("moves the range with the agent key, re-sizes the paper hedge, stakes idle SOL and logs a Memo", async () => {
    const t = setup();
    const m = await t.meet();

    assert.equal(m.number, 1);
    assert.deepEqual(
      m.checks.filter((c) => !c.ok),
      [],
    );

    const lp = decision(m, "lp");
    assert.deepEqual(lp.options, ["price", "reference", "twap"]);
    assert.equal(lp.choice.kind, "move_range");
    assert.equal(lp.choice.kind === "move_range" && lp.choice.candidate, "price");
    assert.equal(lp.outcome.status, "executed");
    assert.ok(lp.outcome.status === "executed" && lp.outcome.source === "devnet");
    assert.match(
      lp.outcome.status === "executed" ? (lp.outcome.explorer ?? "") : "",
      /explorer\.solana\.com\/tx\/.+cluster=devnet/,
    );
    assert.deepEqual(t.vault().range, { lower: 138.1, upper: 151.2 });

    // The range move already re-centers the ratio; the swap alone would not clear its bar either.
    assert.equal(decision(m, "rebalance").outcome.status, "held");

    const hedge = decision(m, "hedge");
    assert.deepEqual(hedge.choice, { kind: "hedge_resize", fromSol: 0.78, toSol: 0.88, trigger: "after-move" });
    assert.ok(
      hedge.outcome.status === "executed" && hedge.outcome.source === "paper" && hedge.outcome.signature === null,
    );
    assert.equal(t.agent.store.hedge(DEMO_VAULT).shortSol, 0.88);

    const lst = decision(m, "lst");
    assert.deepEqual(lst.choice, { kind: "stake", sol: 0.5706 });
    assert.equal(lst.outcome.status, "executed");
    assert.equal(Math.round(lst.sizeUsd * 100) / 100, 81.24);

    // Two program instructions sent with the agent key, none for the paper hedge.
    assert.deepEqual(
      t.program.sent.map((s) => s.tx.action.kind),
      ["move_range", "stake"],
    );
    assert.ok(t.program.sent.every((s) => s.tx.signer === "agent"));

    // Numbers come from the facts: the filled statements carry no citation marks, and the gain is the SPEC's 1.24.
    assert.ok(m.turns.length >= 3);
    for (const turn of m.turns) assert.doesNotMatch(turn.text, /\{F\d+\}/);
    const gain = m.facts.find((f) => f.label === "Center on price: gain over holding");
    assert.equal(gain?.value.toFixed(2), "1.24");
    const bar = m.facts.find((f) => f.label === "Center on price: bar to clear");
    assert.equal(bar?.value.toFixed(2), "1.02");

    assert.ok(m.memo);
    assert.equal(m.memo.seq, 1);
    assert.match(m.memo.hash, /^[0-9a-f]{32}$/);
    const entry = t.agent.memo.entries[0];
    assert.match(
      entry?.text ?? "",
      /^familiar\/1 meeting #1 [0-9a-f]{32} SOL\/USDC meeting 1 \(outside\): lp move_range executed/,
    );
    assert.equal(t.agent.store.meetings.length, 1);
  });

  it("asks the owner to sign a move over the LP tier, with the unsigned transaction", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1; // Tier 1 = 10% of $1,021.80
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    const m = await t.meet();
    const lp = decision(m, "lp");
    assert.equal(lp.outcome.status, "needs-signature");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    assert.equal(lp.limitUsd.toFixed(2), "102.18");
    const request = t.agent.store.signatures[0];
    assert.equal(request?.job, "lp");
    assert.equal(request?.status, "pending");
    assert.ok(request?.transaction);
    assert.equal(JSON.parse(Buffer.from(request.transaction, "base64").toString()).signer, "owner");
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "move_range"));
  });

  it("sends a narrower range to the owner at any tier (WidthNeedsOwner)", async () => {
    const t = setup();
    for (const c of t.data.candidates) if (c.id !== "hold") c.narrower = true;
    const lp = decision(await t.meet(), "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "WidthNeedsOwner");
  });

  it("never moves to the range the vault already has", async () => {
    const t = setup();
    t.vault().range = { lower: 138.1, upper: 151.2 };
    t.data.candidates = t.data.candidates.filter((c) => c.id === "hold" || c.id === "price");
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.choice.kind, "hold");
  });

  it("waits out the LP cooldown instead of sending", async () => {
    const t = setup();
    await t.meet();
    t.clock.advance(10); // LP Tier 2 waits 15 min
    t.data.hedge.justMoved = false;
    const second = await t.meet();
    const lp = decision(second, "lp");
    assert.equal(lp.outcome.status, "waiting");
    assert.equal(lp.outcome.status === "waiting" && lp.outcome.until, "2026-12-08T13:15:00.000Z");
    assert.equal(t.program.sent.filter((s) => s.tx.action.kind === "move_range").length, 1);
  });

  it("does not let the agent act on a stale CoinGecko reference", async () => {
    const t = setup();
    t.data.referenceAgeSec = 180;
    const m = await t.meet();
    assert.equal(m.checks.find((c) => c.name === "reference-fresh")?.ok, false);
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "StaleReference");
  });

  it("blocks every job when a token has a live freeze authority, and sends nothing", async () => {
    const t = setup();
    const usdc = t.vault().mints.usdc;
    const info = t.data.tokens[usdc];
    assert.ok(info);
    Object.assign(info, { ok: false, blocks: ["Someone can freeze it: freeze authority 9xQe…VFin."] });
    const m = await t.meet();
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
    assert.equal(t.program.sent.length, 0);
    assert.ok(m.memo, "the blocked meeting is still logged");
  });

  it("a failed token with no reason still says why the meeting is blocked", async () => {
    const t = setup();
    const info = t.data.tokens[t.vault().mints.usdc];
    assert.ok(info);
    Object.assign(info, { ok: false, blocks: [] });
    const m = await t.meet();
    const failed = m.checks.filter((c) => c.name === "token-safety" && !c.ok);
    assert.ok(failed.length > 0);
    assert.ok(failed.every((c) => c.detail.length > 0));
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
  });

  it("blocks every job when the token check itself cannot run", async () => {
    const t = setup();
    t.data.tokenSafety = async () => {
      throw new Error("RPC down");
    };
    const m = await t.meet();
    const check = m.checks.find((c) => c.name === "token-safety");
    assert.equal(check?.ok, false);
    assert.match(check?.detail ?? "", /could not be checked: RPC down/);
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
    assert.equal(t.program.sent.length, 0);
  });

  it("a signal without enough history is no risk signal and no fact", async () => {
    const t = setup();
    t.data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    t.data.hedge = { ...t.data.hedge, justMoved: false, shortSol: 0.88 };
    t.agent.store.hedge(DEMO_VAULT).shortSol = 0.88;
    const m = await t.meet();
    assert.ok(!m.facts.some((f) => f.label.startsWith("Open interest") || f.label.startsWith("Funding vs")));
    // Without a risk signal the hedge stays at its 25% target instead of going to the tier cap.
    assert.equal(decision(m, "hedge").choice.kind, "hold");
  });

  it("every fact says who supplied it and when (demo numbers are never tagged as CoinGecko)", async () => {
    const t = setup();
    const m = await t.meet();
    assert.ok(m.facts.length > 10);
    for (const f of m.facts) {
      assert.equal(f.provider, "demo");
      assert.ok(Number.isFinite(Date.parse(f.fetchedAt)), `${f.label} has a fetch time`);
    }
    const ref = m.facts.find((f) => f.label === "CoinGecko reference");
    assert.equal(ref?.fetchedAt, "2026-12-08T12:59:48.000Z");
    assert.equal(m.facts.find((f) => f.label === "JitoSOL pool ratio")?.tool, "stake_pool");
  });

  it("a missing stake pool ratio stakes nothing", async () => {
    const t = setup();
    t.data.poolRatioNow = null;
    const lst = decision(await t.meet(), "lst");
    assert.equal(lst.choice.kind, "hold");
  });

  it("a new vault with no range yet holds the LP job instead of scoring moves against a 0..0 range", async () => {
    const t = setup();
    t.vault().range = { lower: 0, upper: 0 };
    t.vault().holdings.lpSol = 0;
    const m = await t.meet();
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "held" && /No range yet/.test(lp.outcome.reason), JSON.stringify(lp.outcome));
    assert.ok(m.facts.every((f) => Number.isFinite(f.value)));
  });

  it("a vault with no stake pool chosen holds the LST job instead of proposing a stake the program refuses", async () => {
    const t = setup();
    t.vault().mints.jitoSol = null;
    const lst = decision(await t.meet(), "lst");
    assert.ok(lst.outcome.status === "held" && /No stake pool chosen/.test(lst.outcome.reason));
    assert.equal(t.agent.store.signatures.filter((s) => s.job === "lst").length, 0);
  });

  it("with no pool ratio, holds JitoSOL as it is: no new staking and no depeg request", async () => {
    const t = setup();
    t.data.poolRatioNow = null;
    t.data.lst = { ...t.data.lst, jitoSolHeld: 0.5333 };
    const lst = decision(await t.meet(), "lst");
    assert.ok(lst.outcome.status === "held" && /No stake pool ratio/.test(lst.outcome.reason));
    assert.equal(t.agent.store.signatures.filter((s) => s.job === "lst").length, 0);
  });

  it("with no pool ratio, still gives the LP the SOL it needs back from JitoSOL", async () => {
    const t = setup();
    t.data.poolRatioNow = null;
    t.data.lst = { ...t.data.lst, jitoSolHeld: 0.5333, needSol: 0.30004 };
    const lst = decision(await t.meet(), "lst");
    assert.deepEqual(lst.choice, { kind: "unstake", sol: 0.3 });
  });

  it("a need under 0.0001 SOL unstakes nothing (no 0 SOL instruction)", async () => {
    for (const poolRatioNow of [null, 1.07]) {
      const t = setup();
      t.data.poolRatioNow = poolRatioNow;
      t.data.lst = { ...t.data.lst, jitoSolHeld: 0.5333, needSol: 0.00004 };
      const lst = decision(await t.meet(), "lst");
      assert.notEqual(lst.choice.kind, "unstake", `pool ratio ${poolRatioNow}`);
      assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "unstake"));
    }
  });

  it("on a JitoSOL depeg, stakes nothing new and asks the owner about unstaking", async () => {
    const t = setup();
    // 0.8% under the 1.07 pool ratio for the whole day.
    t.data.lst = { ...t.data.lst, marketRatios: flatRatios(1.0614), jitoSolHeld: 0.5333 };
    const m = await t.meet();
    const lst = decision(m, "lst");
    assert.equal(lst.choice.kind, "unstake");
    assert.ok(lst.outcome.status === "needs-signature" && lst.outcome.reason === "Depeg");
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "stake" || s.tx.action.kind === "unstake"));
    const gap = m.facts.find((f) => f.label === "JitoSOL/SOL market vs pool, 6-hour median");
    assert.ok(gap && Math.abs(gap.value + (1.07 - 1.0614) / 1.07) < 1e-12, JSON.stringify(gap));
  });

  it("one hour's dip in the market ratio does not stop staking (DES-1068)", async () => {
    const t = setup();
    // 7VF8's 12-11 meeting 19: the last hourly point 1.39% under the pool ratio, the hours before at the pool ratio.
    const ratios = flatRatios(1.07);
    ratios[ratios.length - 1] = { t: ratios.at(-1)?.t ?? 0, ratio: 1.07 * (1 - 0.0139) };
    t.data.lst = { ...t.data.lst, marketRatios: ratios };
    const lst = decision(await t.meet(), "lst");
    assert.equal(lst.choice.kind, "stake");
    assert.ok(lst.outcome.status !== "needs-signature" || lst.outcome.reason !== "Depeg");
  });

  it("asks for a signature when the hedge target is above the Hedge tier cap (paper, no transaction)", async () => {
    const t = setup();
    t.agent.store.hedge(DEMO_VAULT).targetRatio = 0.6; // Hedge Tier 1 allows 25% of delta
    const hedge = decision(await t.meet(), "hedge");
    assert.ok(hedge.outcome.status === "needs-signature" && hedge.outcome.reason === "OverTierLimit");
    assert.equal(t.agent.store.hedge(DEMO_VAULT).shortSol, 0.78);
    const request = t.agent.store.signatures.find((s) => s.job === "hedge");
    assert.equal(request?.transaction, null);
  });

  it("Nyx's objection on a close call lets Kit hold", async () => {
    const t = setup({ model: demoModel({ nyx: "oppose", kit: { lp: "hold" } }) });
    // Close call: gain 1.24 is under twice the 1.02 bar.
    const lp = decision(await t.meet(), "lp");
    assert.ok(lp.options.includes("hold"));
    assert.equal(lp.outcome.status, "held");
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "move_range"));
  });

  it("holds every job when the model fails, and sends nothing", async () => {
    const t = setup({
      model: new ScriptedModel(() => {
        throw new Error("API down");
      }),
    });
    const m = await t.meet();
    assert.ok(m.decisions.every((d) => d.outcome.status === "held"));
    assert.equal(t.program.sent.length, 0);
    assert.ok(m.turns.every((turn) => turn.model === "rules"));
  });

  it("keeps forced safety steps when Kit's model fails: the LP still gets its SOL back", async () => {
    const t = setup({
      model: new ScriptedModel((r) => {
        if (r.agent === "kit") throw new Error("Kit timed out");
        return demoModel().complete(r);
      }),
    });
    t.data.lst = { ...t.data.lst, needSol: 0.3, jitoSolHeld: 0.5 };
    const m = await t.meet();
    assert.deepEqual(decision(m, "lst").choice, { kind: "unstake", sol: 0.3 });
    assert.equal(decision(m, "lst").outcome.status, "executed");
    for (const job of ["lp", "rebalance", "hedge"] as const) assert.equal(decision(m, job).outcome.status, "held");
  });

  it("rounds sizes down, so a hedge exactly at the tier cap stays inside it and a stake never exceeds idle SOL", async () => {
    const t = setup();
    t.data.hedge = { ...t.data.hedge, deltaSol: 3.5271 };
    t.agent.store.hedge(DEMO_VAULT).targetRatio = 0.1; // the risk signal lifts it to the Tier 1 cap, 25%
    t.data.lst = { ...t.data.lst, idleSol: 0.57055 };
    t.vault().holdings.idleSol = 0.57055;
    const m = await t.meet();
    const hedge = decision(m, "hedge");
    assert.ok(hedge.choice.kind === "hedge_resize" && hedge.choice.toSol === 0.8817, JSON.stringify(hedge.choice));
    assert.equal(hedge.outcome.status, "executed");
    assert.deepEqual(decision(m, "lst").choice, { kind: "stake", sol: 0.5705 });
  });

  it("says a hedge target under the smallest re-size is too small, not on target (DES-1035)", async () => {
    // The 7VF8 vault on 12-11: $2.14, Tier 3, LP delta 0.0188 SOL, target 25%, no short. The target 0.0047 SOL is
    // off by more than the drift, but under the 0.01 SOL smallest re-size.
    const t = setup();
    t.vault().tiers.hedge.tier = 3;
    t.data.outsideNow = demoSignals({ oi: null, fundingVs: null }); // no risk signal, as on 12-11
    t.data.hedge = { ...t.data.hedge, deltaSol: 0.0188, justMoved: false, fundingAgainstDaily: 0 };
    t.agent.store.hedge(DEMO_VAULT).shortSol = 0;
    const m = await t.meet();
    const hedge = decision(m, "hedge");
    assert.deepEqual(hedge.outcome, {
      status: "held",
      reason: "The target short is under the smallest re-size, so no short is opened",
    });
    const fact = (label: string) => m.facts.find((f) => hedge.facts.includes(f.id) && f.label === label)?.value;
    assert.equal(fact("Paper short target"), 0.0047);
    assert.equal(fact("Smallest paper short re-size"), 0.01);

    // A short already held, off its target by less than the smallest re-size: it stays, and says so.
    const held = setup();
    held.vault().tiers.hedge.tier = 3;
    held.data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    held.data.hedge = { ...held.data.hedge, deltaSol: 0.1, justMoved: false, fundingAgainstDaily: 0 };
    held.agent.store.hedge(DEMO_VAULT).shortSol = 0.03;
    const kept = decision(await held.meet(), "hedge");
    assert.deepEqual(kept.outcome, {
      status: "held",
      reason: "The change to the target short is under the smallest re-size, so the paper short stays as it is",
    });

    // On its target (inside the drift, no other trigger): the old sentence, with no extra facts.
    const on = setup();
    on.data.hedge = { ...on.data.hedge, deltaSol: 3.12, justMoved: false, fundingAgainstDaily: 0 };
    const at = await on.meet();
    const onTarget = decision(at, "hedge");
    assert.deepEqual(onTarget.outcome, { status: "held", reason: "The paper short is on its target" });
    assert.equal(at.facts.filter((f) => onTarget.facts.includes(f.id) && f.label === "Paper short target").length, 0);
  });

  it("a trigger whose target the short already holds is on its target, not under the smallest re-size (DES-1035)", async () => {
    const cases: { name: string; tier: Tier; risk: boolean; shortSol: number; hedge: Partial<HedgePaper> }[] = [
      { name: "out of range above, no short", tier: 1, risk: false, shortSol: 0, hedge: { outOfRange: "above" } },
      {
        name: "funding high, short already halved",
        tier: 1,
        risk: false,
        shortSol: 0.39,
        hedge: { fundingAgainstDaily: 0.01 },
      },
      { name: "risk signal, short already at the Tier 3 cap", tier: 3, risk: true, shortSol: 2.34, hedge: {} },
      {
        name: "range just moved, short already on target",
        tier: 1,
        risk: false,
        shortSol: 0.78,
        hedge: { justMoved: true },
      },
    ];
    for (const c of cases) {
      const t = setup();
      t.vault().tiers.hedge.tier = c.tier;
      if (!c.risk) t.data.outsideNow = demoSignals({ oi: null, fundingVs: null });
      t.data.hedge = { ...t.data.hedge, deltaSol: 3.12, justMoved: false, fundingAgainstDaily: 0, ...c.hedge };
      t.agent.store.hedge(DEMO_VAULT).shortSol = c.shortSol;
      const m = await t.meet();
      const hedge = decision(m, "hedge");
      assert.deepEqual(hedge.outcome, { status: "held", reason: "The paper short is on its target" }, c.name);
      assert.ok(!m.facts.some((f) => hedge.facts.includes(f.id) && f.label === "Paper short target"), c.name);
    }
  });

  it("closes a held paper short when the hedge drops to Tier 0 or the owner turns it off", async () => {
    for (const how of ["tier-0", "off"] as const) {
      const t = setup();
      if (how === "tier-0") t.vault().tiers.hedge.tier = 0;
      else t.agent.store.hedge(DEMO_VAULT).on = false;
      const hedge = decision(await t.meet(), "hedge");
      assert.deepEqual(hedge.choice, { kind: "hedge_resize", fromSol: 0.78, toSol: 0, trigger: "unwind" }, how);
      assert.equal(hedge.outcome.status, "executed", how);
      assert.equal(t.agent.store.hedge(DEMO_VAULT).shortSol, 0, how);
    }
  });

  it("treats an unreadable reference price as stale: price-dependent actions go to the owner", async () => {
    const t = setup();
    t.data.reference = async () => {
      throw new Error("CoinGecko 429");
    };
    const m = await t.meet();
    const check = m.checks.find((c) => c.name === "reference-fresh");
    assert.equal(check?.ok, false);
    assert.match(check?.detail ?? "", /could not read it \(CoinGecko 429\)/);
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "StaleReference");
    assert.ok(!m.facts.some((f) => f.label === "CoinGecko reference"));
  });

  it("holds on-chain jobs when the pool is more than 2% off CoinGecko, and asks no one to sign", async () => {
    const t = setup();
    t.data.referencePrice = 145.4; // pool 142.38: 2.08% apart
    const m = await t.meet();
    assert.equal(m.checks.find((c) => c.name === "reference-near-pool")?.ok, false);
    for (const job of ["lp", "lst"] as const) {
      const d = decision(m, job);
      assert.ok(d.outcome.status === "held" && /off CoinGecko/.test(d.outcome.reason), job);
      assert.equal(d.nyx, "oppose");
      assert.ok(d.facts.length > 0 && d.limitUsd > 0, `${job} keeps its facts and limit`);
    }
    // Nyx holds them before Kit chooses: Kit is never shown them as options.
    const nyxAt = m.turns.findIndex((x) => x.agent === "nyx" && /off CoinGecko/.test(x.text));
    const kitAt = m.turns.findIndex((x) => x.agent === "kit");
    assert.ok(nyxAt >= 0 && (kitAt === -1 || nyxAt < kitAt));
    assert.equal(decision(m, "hedge").outcome.status, "executed", "the paper hedge is no trade");
    assert.equal(t.agent.store.signatures.length, 0);
    assert.equal(t.program.sent.length, 0);

    t.clock.advance(60);
    t.data.referencePrice = 142.6; // back within 0.2%
    const next = await t.meet();
    assert.equal(decision(next, "lp").outcome.status, "executed");
  });

  it("a stale reference is not read as a pool gap: it stays the owner's StaleReference case", async () => {
    const t = setup();
    t.data.referencePrice = 150;
    t.data.referenceAgeSec = 600;
    const m = await t.meet();
    assert.ok(!m.checks.some((c) => c.name === "reference-near-pool"));
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "StaleReference");
  });

  it("blocks every job when a tool cannot be read, and still keeps the meeting and its tier changes", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 1, cap: 2 };
    t.data.scoredQueue = [0.001, 0.001, 0.001, 0.001, 0.001].map((v, i) => ({
      vault: DEMO_VAULT,
      meeting: `prev-${i}`,
      job: "rebalance" as const,
      vsBaseline: v,
      source: "devnet" as const,
      at: `2026-12-08T0${i}:30:00.000Z`,
    }));
    t.data.hedgePaper = async () => {
      throw new Error("timeout");
    };
    const m = await t.meet();
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
    const lpOutcome = decision(m, "lp").outcome;
    assert.match(lpOutcome.status === "blocked" ? lpOutcome.reason : "", /hedge_paper/);
    assert.deepEqual(
      m.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["rebalance", 1, 2]],
    );
    assert.equal(t.agent.store.meetings.at(-1)?.id, m.id);
    assert.equal(t.program.sent.filter((s) => s.tx.action.kind !== "set_tier").length, 0);
  });

  it("still swaps to re-center when the range move waits for the owner", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    t.data.rebalance = { ...t.data.rebalance, gainUsd: 3 };
    const m = await t.meet();
    assert.equal(decision(m, "lp").outcome.status, "needs-signature");
    assert.deepEqual(decision(m, "rebalance").choice, { kind: "swap", side: "sell_sol", amountUsd: 71.5 });
    assert.equal(decision(m, "rebalance").outcome.status, "executed");

    const u = setup();
    u.data.rebalance = { ...u.data.rebalance, gainUsd: 3 };
    const moved = await u.meet();
    assert.equal(decision(moved, "lp").outcome.status, "executed");
    const rb = decision(moved, "rebalance");
    assert.ok(rb.outcome.status === "held" && /re-centered/.test(rb.outcome.reason));
  });

  it("swaps back to the target share only when the gain clears twice the cost, and says why it holds", async () => {
    const base = { side: "sell_sol" as const, swapUsd: 71.5, gainUsd: 0.2, costUsd: 0.09, limitedByIdle: false };
    const cases: [Partial<typeof base> & { solShare?: number }, RegExp | null][] = [];
    cases.push([{ gainUsd: 0.19 }, null]); // 0.19 > 2 x 0.09: swap
    cases.push([{ gainUsd: 0.18 }, /does not gain more than twice its cost/]);
    cases.push([{ swapUsd: 0, gainUsd: 0, limitedByIdle: true }, /no idle token to swap/]);
    cases.push([{ swapUsd: 0, gainUsd: 0, solShare: 0.5 }, /at its target SOL share/]);
    for (const [change, held] of cases) {
      const t = setup();
      // Keep the range, so the LP move does not re-center the ratio first.
      for (const c of t.data.candidates) if (c.id !== "hold") c.lvrUsd = 99;
      t.data.rebalance = { ...t.data.rebalance, ...base, ...change };
      const m = await t.meet();
      const rb = decision(m, "rebalance");
      if (held === null) {
        assert.deepEqual(rb.choice, { kind: "swap", side: "sell_sol", amountUsd: 71.5 });
      } else {
        assert.ok(rb.outcome.status === "held" && held.test(rb.outcome.reason), JSON.stringify(rb.outcome));
      }
      const bar = m.facts.find((f) => f.label === "Rebalance: bar to clear");
      assert.equal(bar?.value, 0.18);
    }
  });

  it("keeps the vault as the meeting saw it, for scoring the result later", async () => {
    const t = setup();
    const before = structuredClone(t.vault());
    const m = await t.meet();
    assert.equal(m.state.price, before.price);
    assert.deepEqual(m.state.range, before.range);
    assert.deepEqual(m.state.holdings, before.holdings);
    assert.equal(m.state.valueUsd, before.valueUsd);
  });

  it("tells the hedge tool the LP moved when its last range move is newer than the short's sizing", async () => {
    const t = setup();
    const seen: boolean[] = [];
    const real = t.data.hedgePaper.bind(t.data);
    t.data.hedgePaper = (vault, hedge) => {
      seen.push(hedge.justMoved);
      return real(vault, hedge);
    };
    const again = async (sizedAt: string) => {
      t.agent.store.hedge(DEMO_VAULT).updatedAt = sizedAt;
      t.clock.advance(60);
      await t.agent.council.meet(DEMO_VAULT, { reason: "scheduled", detail: "hourly" });
    };
    t.agent.store.lastMoveAt.set(DEMO_VAULT, "2026-12-08T11:00:00.000Z");
    await again("2026-12-08T12:00:00.000Z");
    // A tier raise restarts the program's LP clock, but the range did not move.
    t.agent.store.lastMoveAt.set(DEMO_VAULT, "2026-12-08T11:00:00.000Z");
    t.vault().lastActionAt.lp = "2026-12-08T12:30:00.000Z";
    await again("2026-12-08T12:00:00.000Z");
    t.agent.store.lastMoveAt.set(DEMO_VAULT, "2026-12-08T12:30:00.000Z");
    await again("2026-12-08T12:00:00.000Z");
    assert.deepEqual(seen, [false, false, true]);
  });

  it("records the range move time when the agent moves it, not when a tier raise restarts the LP clock", async () => {
    const t = setup();
    const m = await t.meet();
    assert.equal(decision(m, "lp").outcome.status, "executed");
    assert.equal(t.agent.store.lastMoveAt.get(DEMO_VAULT), t.clock.now());
    assert.equal((await t.agent.vaultView(DEMO_VAULT)).lastMoveAt, t.clock.now());
  });

  it("rejects an answer that writes digits itself, and falls back to the rules when the retry does too", async () => {
    const model = new ScriptedModel((r) => {
      if (r.agent === "lumen") return { read: "spike", proposed: ["price"], statement: "Price is up 5% today." };
      return demoModel().complete(r);
    });
    const t = setup({ model });
    const m = await t.meet();
    const lumen = m.turns.find((x) => x.agent === "lumen");
    assert.equal(lumen?.model, "rules");
    assert.doesNotMatch(lumen?.text ?? "", /5%/);
    assert.equal(model.calls.filter((c) => c.agent === "lumen").length, 2);
  });

  it("asks once more, saying why, when only the statement was rejected (DES-991)", async () => {
    let lumenCalls = 0;
    const model = new ScriptedModel((r) => {
      if (r.agent !== "lumen") return demoModel().complete(r);
      lumenCalls += 1;
      return lumenCalls === 1
        ? { read: "range-bound", proposed: [], statement: "Price is up 5% today." }
        : { read: "range-bound", proposed: [], statement: "The pool price sits at {F1}." };
    });
    const t = setup({ model });
    const m = await t.meet();
    const lumen = m.turns.find((x) => x.agent === "lumen");
    assert.equal(lumen?.model, "scripted");
    assert.match(lumen?.text ?? "", /^The pool price sits at /);
    const asked = model.calls.filter((c) => c.agent === "lumen").map((c) => c.prompt);
    assert.equal(asked.length, 2);
    assert.match(asked[1] ?? "", /Your last answer was rejected: statement writes a digit itself/);
    assert.ok(asked[1]?.startsWith(asked[0] ?? "-"), "the retry keeps the whole first prompt");
  });

  it("shows a rejected statement over 600 characters cut at 600 in the retry", async () => {
    let lumenCalls = 0;
    const long = `Price is up 5% today.${" And so on.".repeat(100)}`;
    const model = new ScriptedModel((r) => {
      if (r.agent !== "lumen") return demoModel().complete(r);
      lumenCalls += 1;
      return { read: "range-bound", proposed: [], statement: lumenCalls === 1 ? long : "The pool price sits at {F1}." };
    });
    const t = setup({ model });
    await t.meet();
    const retry = model.calls.filter((c) => c.agent === "lumen")[1]?.prompt ?? "";
    assert.ok(retry.includes(`${JSON.stringify(`${long.slice(0, 600)}…`)}`));
    assert.ok(!retry.includes(long));
  });

  it("does not ask again when the call itself fails", async () => {
    const model = new ScriptedModel((r) => {
      if (r.agent === "lumen") throw new Error("overloaded");
      return demoModel().complete(r);
    });
    const t = setup({ model });
    const m = await t.meet();
    assert.equal(m.turns.find((x) => x.agent === "lumen")?.model, "rules");
    assert.equal(model.calls.filter((c) => c.agent === "lumen").length, 1);
  });

  it("asks Nyx once more when its jobs' statements are rejected, showing every one, and keeps the answer", async () => {
    let nyxCalls = 0;
    const model = new ScriptedModel(async (r) => {
      const answer = (await demoModel().complete(r)) as Record<string, { verdict: string; statement: string }>;
      if (r.agent !== "nyx") return answer;
      nyxCalls += 1;
      if (nyxCalls === 1) {
        for (const job of Object.keys(answer)) answer[job] = { verdict: "pass", statement: "Down 7% since yesterday." };
      }
      return answer;
    });
    const t = setup({ model });
    const m = await t.meet();
    const asked = model.calls.filter((c) => c.agent === "nyx").map((c) => c.prompt);
    assert.equal(asked.length, 2);
    assert.match(asked[1] ?? "", /statement writes a digit itself in "Down 7% since yesterday\."/);
    // Every rejected job is shown at once, so one retry fixes them all.
    const jobs = ["lp", "rebalance", "hedge", "lst"];
    const shown = jobs.filter((job) => (asked[1] ?? "").includes(`${job}: statement writes a digit itself`));
    assert.ok(shown.length >= 2, `rejected jobs shown: ${shown.join(", ")}`);
    assert.ok(m.turns.some((x) => x.agent === "nyx" && x.model === "scripted"));
    assert.ok(!m.turns.some((x) => x.agent === "nyx" && /did not answer/.test(x.text)));
  });

  it("only one meeting per vault at a time", async () => {
    const t = setup();
    const first = t.meet();
    await assert.rejects(t.meet(), /already running/);
    await first;
  });
});

describe("per-job tiers in a meeting", () => {
  const results = (job: Job, values: number[], start = 0): ScoredResult[] =>
    values.map((v, i) => ({
      vault: DEMO_VAULT,
      meeting: `prev-${job}-${start + i}`,
      job,
      vsBaseline: v,
      source: "devnet" as const,
      at: `2026-12-08T0${(start + i) % 10}:30:00.000Z`,
    }));

  it("raises a job's tier when 4 of its last 5 results beat the baseline, after the meeting acts", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 1, cap: 2 };
    t.data.scoredQueue = results("rebalance", [0.001, 0.002, -0.0005, 0.0007, 0.0004]);
    const m = await t.meet();
    assert.equal(m.tierChanges.length, 1);
    const change = m.tierChanges[0];
    assert.equal(change?.job, "rebalance");
    assert.equal(change?.from, 1);
    assert.equal(change?.to, 2);
    assert.equal(change?.by, "results");
    assert.ok(change?.memo?.hash);
    assert.equal(t.vault().tiers.rebalance.tier, 2);
    // The program starts the new tier's wait with a raise, so the meeting acts first, at the tier it began with.
    assert.equal(decision(m, "rebalance").tier, 1);
    const kinds = t.program.sent.map((s) => s.tx.action.kind);
    assert.equal(kinds.at(-1), "set_tier");
    // Only that job moved.
    assert.equal(t.vault().tiers.lp.tier, 2);
    assert.equal(t.vault().tiers.hedge.tier, 1);
    // The set_tier instruction was sent with the agent key and the change has its own Memo.
    assert.ok(t.program.sent.some((s) => s.tx.action.kind === "set_tier"));
    assert.ok(t.agent.memo.entries.some((e) => e.kind === "tier"));
  });

  it("drops a job one step at once when a single result loses more than 1%", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [0.002, -0.0132]);
    const m = await t.meet();
    assert.deepEqual(
      m.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["lp", 2, 1]],
    );
    assert.equal(decision(m, "lp").tier, 1);
  });

  it("never raises a job above the owner's cap", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [0.001, 0.001, 0.001, 0.001, 0.001]); // LP is at its cap (Tier 2)
    const m = await t.meet();
    assert.equal(m.tierChanges.length, 0);
    assert.equal(t.vault().tiers.lp.tier, 2);
  });

  it("takes each scored result in once", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 0, cap: 3 };
    t.data.scoredQueue = results("rebalance", [0.001, 0.001, 0.001, 0.001, 0.001]);
    await t.meet();
    t.clock.advance(60);
    const second = await t.meet();
    assert.equal(second.tierChanges.length, 0, "the same five results do not raise it again");
    assert.equal(t.vault().tiers.rebalance.tier, 1);
  });

  it("raises a job only once its wait has passed, and the raise starts the new tier's wait (DES-961)", async () => {
    const t = setup();
    t.vault().tiers.lp = { tier: 2, cap: 3 };
    t.data.scoredQueue = results("lp", [0.001, 0.002, 0.001, 0.0007, 0.0004]);
    // The meeting moves the range: LP Tier 2 then waits 15 minutes, so the raise is not sent at its end.
    const first = await t.meet();
    assert.equal(decision(first, "lp").outcome.status, "executed");
    assert.deepEqual(first.tierChanges, []);
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "set_tier"));
    assert.equal(t.vault().tiers.lp.tier, 2);

    // 20 minutes later the wait is over: the next meeting sends the raise from the same results (at its start: it
    // already waited once).
    t.clock.advance(20);
    for (const c of t.data.candidates) if (c.id !== "hold") c.lvrUsd = 99; // nothing to move this time
    const second = await t.meet();
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["lp", 2, 3]],
    );
    assert.equal(t.vault().tiers.lp.tier, 3);
    assert.equal(t.vault().lastActionAt.lp, t.clock.now());

    // Right after the raise a move waits out the new tier's 5 minutes: a waiting card, not a signature request.
    t.data.candidates = new FakeData(t.clock).candidates;
    const third = await t.meet();
    assert.equal(decision(third, "lp").outcome.status, "waiting");
  });

  it("a job that acts in every meeting still rises: a raise that waited goes out at the next meeting's start", async () => {
    const t = setup();
    t.vault().tiers.lp = { tier: 2, cap: 3 };
    t.data.scoredQueue = results("lp", [0.001, 0.002, 0.001, 0.0007, 0.0004]);
    const first = await t.meet();
    assert.equal(decision(first, "lp").outcome.status, "executed");
    assert.deepEqual(first.tierChanges, []);
    // The next meeting would move again; the raise goes first, and the move then waits out the new tier's wait.
    t.clock.advance(20);
    const second = await t.meet();
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["lp", 2, 3]],
    );
    assert.equal(t.vault().tiers.lp.tier, 3);
    assert.equal(decision(second, "lp").outcome.status, "waiting");
  });

  it("the demo program refuses an agent raise that skips a step, goes over the cap or cuts a wait short", async () => {
    const t = setup();
    const v = t.vault();
    v.tiers.lp = { tier: 1, cap: 3 };
    const sim = async (tier: 0 | 1 | 2 | 3) =>
      t.program.simulate(await t.program.prepare(DEMO_VAULT, { kind: "set_tier", job: "lp", tier }, "agent", null));
    assert.deepEqual(await sim(3), {
      ok: false,
      programError: "TierRaiseNotAllowed",
      message: "one step at a time, up to the cap",
      logs: [],
    });
    v.lastActionAt.lp = t.clock.now();
    const waiting = await sim(2);
    assert.ok(!waiting.ok && waiting.programError === "CooldownActive");
    assert.ok((await sim(0)).ok, "lowering is always allowed");
    v.tiers.lp = { tier: 1, cap: 1 };
    t.clock.advance(31);
    const capped = await sim(2);
    assert.ok(!capped.ok && capped.programError === "TierRaiseNotAllowed");
  });

  it("retries a tier change whose transaction failed: a loss over 1% is never dropped", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [-0.0132]);
    t.program.failNextSend = true; // the set_tier send fails
    const first = await t.meet();
    assert.equal(first.tierChanges.length, 0);
    assert.equal(t.vault().tiers.lp.tier, 2);
    t.clock.advance(60);
    const second = await t.meet();
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["lp", 2, 1]],
    );
  });

  it("a lost set_tier answer that landed after all is the result's change, never a second step down", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [-0.0132]);
    t.program.loseNextAnswer = true; // set_tier lands, its answer is lost
    const first = await t.meet();
    assert.equal(first.tierChanges.length, 0);
    assert.equal(t.vault().tiers.lp.tier, 1, "it landed on chain");
    t.clock.advance(60);
    const second = await t.meet();
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to, c.by]),
      [["lp", 2, 1, "results"]],
    );
    assert.equal(t.vault().tiers.lp.tier, 1, "not 0: the loss is applied once");
    assert.ok(second.tierChanges[0]?.memo, "logged as a Memo");
  });

  it("a lost set_tier that lands later never skips an earlier result still waiting (another job's failed send)", async () => {
    const t = setup();
    // LP's loss at 01:30 fails to send; the hedge's loss at 05:30 lands but its answer is lost.
    t.data.scoredQueue = [...results("lp", [-0.0132], 1), ...results("hedge", [-0.0132], 5)];
    t.program.failNextSend = true;
    t.program.loseNextAnswer = true;
    const first = await t.meet();
    assert.equal(first.tierChanges.length, 0);
    assert.equal(t.vault().tiers.lp.tier, 2);
    assert.equal(t.vault().tiers.hedge.tier, 0, "the hedge's set_tier landed");
    t.clock.advance(60);
    const second = await t.meet();
    assert.deepEqual(second.tierChanges.map((c) => [c.job, c.from, c.to]).sort(), [
      ["hedge", 1, 0],
      ["lp", 2, 1],
    ]);
    assert.equal(t.vault().tiers.lp.tier, 1, "the LP loss is not lost");
  });

  it("raises nothing while the token check blocks, and raises once a meeting passes it", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 1, cap: 2 };
    t.data.scoredQueue = results("rebalance", [0.001, 0.002, -0.0005, 0.0007, 0.0004]);
    const info = t.data.tokens[t.vault().mints.usdc];
    assert.ok(info);
    Object.assign(info, { ok: false, blocks: ["Someone can freeze it."] });
    const blockedMeeting = await t.meet();
    assert.deepEqual(blockedMeeting.tierChanges, []);
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "set_tier"));
    assert.equal(t.vault().tiers.rebalance.tier, 1);
    Object.assign(info, { ok: true, blocks: [] });
    t.clock.advance(60);
    const next = await t.meet();
    assert.deepEqual(
      next.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["rebalance", 1, 2]],
    );
  });

  it("a raise that waited is not sent at the next start while the token check blocks", async () => {
    const t = setup();
    t.vault().tiers.lp = { tier: 2, cap: 3 };
    t.data.scoredQueue = results("lp", [0.001, 0.002, 0.001, 0.0007, 0.0004]);
    await t.meet(); // moves the range; the raise waits
    const info = t.data.tokens[t.vault().mints.usdc];
    assert.ok(info);
    Object.assign(info, { ok: false, blocks: ["Someone can freeze it."] });
    t.clock.advance(20);
    const blockedMeeting = await t.meet();
    assert.deepEqual(blockedMeeting.tierChanges, []);
    assert.equal(t.vault().tiers.lp.tier, 2);
    Object.assign(info, { ok: true, blocks: [] });
    t.clock.advance(20);
    const next = await t.meet();
    assert.deepEqual(
      next.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["lp", 2, 3]],
    );
  });

  it("hashes a tier change like a meeting: the record without its own memo field", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [-0.0132]);
    const m = await t.meet();
    const change = m.tierChanges[0];
    assert.ok(change?.memo);
    assert.equal(change.memo.hash, recordHash({ ...change, memo: undefined }));
    assert.equal(m.memo?.hash, recordHash({ ...m, memo: undefined }));
  });

  it("shows a tier the owner changed in their wallet as set by the owner, before the next meeting", async () => {
    const t = setup();
    t.data.scoredQueue = results("lp", [-0.0132]);
    await t.meet();
    t.vault().tiers.lp.tier = 2; // the owner raises it back
    const view = await t.agent.vaultView(DEMO_VAULT);
    assert.equal(view.tiers.lp.setBy, "owner");
  });

  it("counts a result that arrives later with the same time as one already taken in", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 0, cap: 3 };
    t.data.scoredQueue = results("rebalance", [0.001, 0.001, 0.001, 0.001]);
    await t.meet();
    t.clock.advance(60);
    const last = t.data.scoredQueue.at(-1);
    assert.ok(last);
    t.data.scoredQueue.push({ ...last, meeting: "same-time" });
    const second = await t.meet();
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to]),
      [["rebalance", 0, 1]],
    );
  });

  it("restarts a job's count when the owner changes its tier in their wallet", async () => {
    const t = setup();
    t.vault().tiers.rebalance = { tier: 0, cap: 3 };
    t.data.scoredQueue = results("rebalance", [0.001, 0.001, 0.001]);
    await t.meet();
    t.vault().tiers.rebalance.tier = 1; // the owner, outside the agent
    t.data.scoredQueue.push(...results("rebalance", [0.001, 0.001], 3));
    t.clock.advance(60);
    const m = await t.meet();
    assert.deepEqual(
      m.tierChanges.map((c) => [c.job, c.by, c.to]),
      [["rebalance", "owner", 1]],
    );
    assert.equal(t.vault().tiers.rebalance.tier, 1, "two results since the owner's change are not five");
  });
});
