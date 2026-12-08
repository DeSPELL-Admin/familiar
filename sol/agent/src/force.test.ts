import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "./config.ts";
import { DEMO_VAULT } from "./fake.ts";
import { scoreDecision } from "./results.ts";
import { setup } from "./test-helpers.ts";
import { FORCED_REASON, type Job, type JobDecision, type MeetingRecord } from "./types.ts";

const decision = (m: MeetingRecord, job: Job): JobDecision => {
  const d = m.decisions.find((x) => x.job === job);
  if (!d) throw new Error(`no ${job} decision`);
  return d;
};

/** The demo market, where no range move clears its bar: the formula keeps the range. */
function noWinningMove(t: ReturnType<typeof setup>) {
  for (const c of t.data.candidates) if (c.id !== "hold") c.lvrUsd = 99;
}

describe("SOL_AGENT_FORCE_ACTION (rehearsal)", () => {
  it("is off by default and takes only range_move", () => {
    assert.equal(loadConfig({}).forceAction, null);
    assert.equal(loadConfig({ SOL_AGENT_FORCE_ACTION: " Range_Move " }).forceAction, "range_move");
    assert.throws(() => loadConfig({ SOL_AGENT_FORCE_ACTION: "swap" }), /must be range_move/);
  });

  it("without it, the formula keeps the range when no move clears its bar", async () => {
    const t = setup();
    noWinningMove(t);
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.choice.kind, "hold");
    assert.equal(lp.forced, undefined);
  });

  it("moves the range once, tagged everywhere, and the next meeting is the formula's again", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    const m = await t.meet();
    const lp = decision(m, "lp");
    assert.equal(lp.choice.kind, "move_range");
    assert.equal(lp.outcome.status, "executed");
    assert.equal(lp.forced, true);
    assert.equal(lp.forcedReason, FORCED_REASON);
    assert.deepEqual(lp.options, [lp.choice.kind === "move_range" ? lp.choice.candidate : ""]);
    // The fact table and the transcript say so.
    const mark = m.facts.find((f) => f.forced);
    assert.ok(mark?.label.includes(FORCED_REASON) && lp.facts.includes(mark.id));
    assert.ok(m.turns.some((x) => x.agent === "kit" && /^Forced \(rehearsal\)/.test(x.text)));
    // Only the LP job is forced.
    for (const job of ["rebalance", "hedge", "lst"] as const) assert.equal(decision(m, job).forced, undefined);
    // The meeting list and the Track record carry the tag.
    const line = t.agent.meetings(DEMO_VAULT)[0]?.lines.find((l) => l.job === "lp");
    assert.equal(line?.forced, true);
    t.clock.advance(60); // the vault's next read shows the new range
    const record = await t.agent.record(DEMO_VAULT);
    assert.ok(record.ledger?.range?.data.ranges.some((r) => r.forced));
    // Never scored: a rehearsal's choice is not the agent's judgment and moves no tier.
    assert.equal(scoreDecision({} as never, m, lp, 1), null);
    assert.equal(t.agent.force.pending, null);

    t.clock.advance(3600);
    const next = decision(await t.meet(), "lp");
    assert.equal(next.choice.kind, "hold");
    assert.equal(next.forced, undefined);
  });

  it("keeps the tier: a forced move over the LP tier goes to the owner, and is spent", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    t.vault().tiers.lp.tier = 1; // 10% of the vault
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    const lp = decision(await t.meet(), "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    assert.equal(lp.forced, true);
    assert.equal(t.agent.store.signatures[0]?.job, "lp");
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "move_range"), "the agent key sent no move");
    assert.equal(t.agent.force.pending, null);
  });

  it("waits while the pool is off CoinGecko: Nyx holds it, and the next meeting makes it", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    t.data.referencePrice = 145.4; // pool 142.38: 2.08% apart
    const held = decision(await t.meet(), "lp");
    assert.ok(held.outcome.status === "held" && /off CoinGecko/.test(held.outcome.reason));
    assert.equal(held.forced, undefined);
    assert.equal(t.agent.force.pending, "range_move");

    t.clock.advance(60);
    t.data.referencePrice = 142.6;
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.forced, true);
    assert.equal(lp.outcome.status, "executed");
  });

  it("waits out the LP cooldown: the move is not tried, so the next meeting makes it", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    // The LP moved 5 minutes ago; at Tier 2 its wait is 15 minutes.
    t.vault().lastActionAt.lp = new Date(Date.parse(t.clock.now()) - 5 * 60_000).toISOString();
    const waited = decision(await t.meet(), "lp");
    assert.equal(waited.outcome.status, "waiting");
    assert.equal(waited.forced, true, "the decision still says it was the forced choice");
    assert.equal(t.agent.force.pending, "range_move");

    t.clock.advance(11 * 60);
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.forced, true);
    assert.equal(lp.outcome.status, "executed");
    assert.equal(t.agent.force.pending, null);
  });

  it("waits for a vault with no range yet", async () => {
    const t = setup({ forceAction: "range_move" });
    t.vault().range = { lower: 0, upper: 0 };
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.choice.kind, "hold");
    assert.equal(t.agent.force.pending, "range_move");
  });
});
