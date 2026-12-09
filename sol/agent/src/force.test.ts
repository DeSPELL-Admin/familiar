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
    // On chain the agent may run other people's vaults: the rehearsal vault must be named.
    const chain = {
      SOL_AGENT_FORCE_ACTION: "range_move",
      SOL_AGENT_PROGRAM: "chain",
      SOL_AGENT_DATA: "coingecko",
      SOL_AGENT_RPC_URL: "http://127.0.0.1:8899",
      SOL_AGENT_PRIVATE_KEY: "not-read-here",
    };
    assert.throws(() => loadConfig(chain), /needs SOL_AGENT_FORCE_VAULT/);
    assert.equal(loadConfig({ ...chain, SOL_AGENT_FORCE_VAULT: "V1" }).forceVault, "V1");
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
    // Kit announces it at Kit's turn, after Nyx.
    const kitAt = m.turns.findIndex((x) => x.agent === "kit" && /^Forced \(rehearsal\)/.test(x.text));
    const nyxAt = m.turns.findIndex((x) => x.agent === "nyx");
    assert.ok(kitAt >= 0 && nyxAt >= 0 && nyxAt < kitAt);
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

  it("keeps the owner's forced request when the next meeting holds the LP: the formula never wanted that move", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    t.vault().tiers.lp.tier = 1; // 10% of the vault
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    await t.meet();
    const request = t.agent.store.signatures[0];
    assert.ok(request?.forced && request.status === "pending");
    t.clock.advance(20 * 60);
    const lp = decision(await t.meet(), "lp");
    assert.ok(lp.choice.kind === "hold" && lp.outcome.status === "held");
    assert.equal(request.status, "pending");
  });

  it("waits while the pool is off CoinGecko: not forced at all that meeting, and the next meeting makes it", async () => {
    const t = setup({ forceAction: "range_move" });
    noWinningMove(t);
    t.data.referencePrice = 145.4; // pool 142.38: 2.08% apart
    const m = await t.meet();
    const held = decision(m, "lp");
    assert.equal(held.choice.kind, "hold");
    assert.equal(held.forced, undefined);
    // The meeting says nothing of a forced move it did not make.
    assert.ok(!m.facts.some((f) => f.forced));
    assert.ok(!m.turns.some((x) => /Forced \(rehearsal\)/.test(x.text)));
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

  it("is for one vault: another vault's meeting leaves it alone", async () => {
    const t = setup({ forceAction: "range_move", forceVault: "SomeOtherVault" });
    noWinningMove(t);
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.choice.kind, "hold");
    assert.equal(t.agent.force.pending, "range_move");
  });

  it("an owner-signed forced move keeps the tag: on the request, the Memo line and the range history", async () => {
    const memos: string[] = [];
    const t = setup({
      forceAction: "range_move",
      memoWriter: {
        write: async (text: string) => {
          memos.push(text);
          return { signature: `memo-${memos.length}` };
        },
      },
    });
    noWinningMove(t);
    t.vault().tiers.lp.tier = 1;
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    const m = await t.meet();
    const lp = decision(m, "lp");
    assert.ok(lp.outcome.status === "needs-signature" && lp.choice.kind === "move_range");
    const request = t.agent.store.signatures[0];
    assert.equal(request?.forced, true);
    assert.ok(
      memos.some((x) => / lp move_range forced needs-signature/.test(x)),
      memos.join("\n"),
    );

    // The owner signs; the vault is seen in the new range at the next read.
    if (!request) throw new Error("no request");
    request.status = "signed";
    request.signedAt = new Date(Date.parse(t.clock.now()) + 30_000).toISOString();
    t.vault().range = { lower: lp.choice.lower, upper: lp.choice.upper };
    t.clock.advance(60);
    const record = await t.agent.record(DEMO_VAULT);
    const ranges = record.ledger?.range?.data.ranges ?? [];
    assert.equal(ranges.length, 2);
    assert.equal(ranges[1]?.forced, true);
    assert.equal(ranges[1]?.memo, null, "the owner's move has no agent Memo");
  });

  it("waits for a vault with no range yet", async () => {
    const t = setup({ forceAction: "range_move" });
    t.vault().range = { lower: 0, upper: 0 };
    const lp = decision(await t.meet(), "lp");
    assert.equal(lp.choice.kind, "hold");
    assert.equal(t.agent.force.pending, "range_move");
  });
});
