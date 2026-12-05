import assert from "node:assert/strict";
import { test } from "node:test";
import { agentCards, agentMovesLine, beatHolding, pct, readScorerVault, resultCell, toneOf } from "./scorecard.ts";

const feedback = (agentId: string) => ({
  agentId,
  link: `https://sepolia.uniscan.xyz/tx/0x${agentId.padStart(64, "0")}`,
});

const BODY = {
  chain: "unichain-sepolia",
  vault: "0x000000000000000000000000000000000000fa01",
  tier: 2,
  progress: { since: null, scored: 2, winsOfLast5: 1 },
  decisions: [
    {
      meetingId: "m3",
      status: "pending",
      decidedAt: "2026-12-04T05:00:00Z",
      dueAt: "2026-12-04T05:08:00Z",
      scoredAt: null,
      vsHold: null,
      agents: [],
    },
    {
      meetingId: "m2",
      status: "scored",
      decidedAt: "2026-12-04T03:00:00Z",
      dueAt: "2026-12-04T03:08:00Z",
      scoredAt: "2026-12-04T03:08:05Z",
      vsHold: -0.0021,
      agents: [
        { agent: "kit", value: -0.0021, basis: "the vault's result against holding", feedback: feedback("12") },
        { agent: "lumen", value: 0.9, basis: "forecast 80% of the time in range, actual 70%", feedback: null },
        { agent: "nyx", value: -0.0021, basis: "passed the move: follows the vault's result", feedback: null },
      ],
    },
    {
      meetingId: "m1",
      status: "scored",
      decidedAt: "2026-12-04T01:00:00Z",
      dueAt: "2026-12-04T01:08:00Z",
      scoredAt: "2026-12-04T01:08:05Z",
      vsHold: 0.0042,
      agents: [
        { agent: "kit", value: 0.0042, basis: "the vault's result against holding", feedback: feedback("11") },
        {
          agent: "lumen",
          value: 0.7,
          basis: "forecast 60% of the time in range, actual 90%",
          feedback: feedback("13"),
        },
      ],
    },
    {
      meetingId: "m0",
      status: "hold",
      decidedAt: "2026-12-04T00:00:00Z",
      dueAt: null,
      scoredAt: null,
      vsHold: null,
      agents: [],
    },
    { meetingId: "broken", status: "lost", decidedAt: "2026-12-04T00:00:00Z", agents: [] },
  ],
  changes: [],
};

const time = (iso: string) => iso.slice(11, 16);

test("readScorerVault keeps readable decisions and drops the rest", () => {
  const view = readScorerVault(BODY);
  assert.ok(view);
  assert.deepEqual(
    view.decisions.map((d) => d.meetingId),
    ["m3", "m2", "m1", "m0"],
  );
  assert.equal(view.progress.winsOfLast5, 1);
  assert.equal(readScorerVault({ error: "scorer_off", reason: "SCORER_PRIVATE_KEY is not set" }), null);
  assert.equal(readScorerVault(null), null);
});

test("readScorerVault ignores a feedback link that is not https", () => {
  const view = readScorerVault({
    decisions: [
      {
        meetingId: "x",
        status: "scored",
        decidedAt: "2026-12-04T00:00:00Z",
        vsHold: 0.01,
        agents: [{ agent: "kit", value: 0.01, basis: "b", feedback: { agentId: "1", link: "javascript:alert(1)" } }],
      },
    ],
  });
  assert.equal(view?.decisions[0]?.agents[0]?.feedback, null);
});

test("beatHolding counts scored moves only", () => {
  const view = readScorerVault(BODY);
  const b = beatHolding(view);
  assert.equal(b.scored, 2);
  assert.equal(b.beat, 1);
  assert.ok(b.total !== null && Math.abs(b.total - 0.0021) < 1e-9);
  assert.deepEqual(beatHolding(null), { scored: 0, beat: 0, total: null });
});

test("agentMovesLine is the Track record's beat-holding numbers", () => {
  // Same numbers as the Track record tile: 1 of 2 scored moves beat holding, +0.21% added up.
  assert.deepEqual(agentMovesLine(beatHolding(readScorerVault(BODY))), {
    value: "+0.21%",
    count: "1 of 2 beat",
    tone: "mint",
  });
  assert.deepEqual(agentMovesLine({ scored: 2, beat: 0, total: -0.0068 }), {
    value: "−0.68%",
    count: "0 of 2 beat",
    tone: "coral",
  });
  assert.deepEqual(agentMovesLine({ scored: 1, beat: 0, total: 0.00001 }), {
    value: "0.00%",
    count: "0 of 1 beat",
    tone: "dim",
  });
  assert.deepEqual(agentMovesLine(beatHolding(null)), { value: "No scored moves yet", count: null, tone: "dim" });
});

test("resultCell shows the score or why there is none", () => {
  const view = readScorerVault(BODY);
  const by = (id: string) => view?.decisions.find((d) => d.meetingId === id);
  assert.deepEqual(resultCell(by("m1"), time), ["+0.42%", "mint"]);
  assert.deepEqual(resultCell(by("m2"), time), ["−0.21%", "coral"]);
  assert.deepEqual(resultCell(by("m3"), time), ["Scored at 05:08", "dim"]);
  assert.deepEqual(resultCell(by("m0"), time), ["Held · not scored", "dim"]);
  assert.equal(resultCell(undefined, time), null);
  const even = readScorerVault({
    decisions: [{ meetingId: "z", status: "scored", decidedAt: "2026-12-04T00:00:00Z", vsHold: 0, agents: [] }],
  });
  assert.deepEqual(
    resultCell(even?.decisions[0], time),
    ["0.00%", "dim"],
    "even with holding is neither gain nor loss",
  );
});

test("a score that rounds to zero is shown as 0.00%, neither gain nor loss", () => {
  assert.equal(pct(0.0042), "+0.42%");
  assert.equal(pct(-0.0021), "−0.21%");
  assert.equal(pct(-0.0001), "−0.01%", "the smallest loss shown keeps its sign");
  assert.equal(pct(0), "0.00%");
  assert.equal(pct(-0.000012), "0.00%", "the live Hedera move: −0.0012% is not a red −0.00%");
  assert.equal(pct(0.000012), "0.00%");
  assert.equal(pct(-0.000012, 4), "−0.0012%", "with more places the sign comes back");
  assert.equal(toneOf(-0.000012), "dim");
  assert.equal(toneOf(-0.0001), "coral");
  assert.equal(toneOf(0.0001), "mint");
  const tiny = readScorerVault({
    decisions: [
      {
        meetingId: "t",
        status: "scored",
        decidedAt: "2026-12-04T00:00:00Z",
        vsHold: -0.000012,
        agents: [
          { agent: "kit", value: -0.000012, basis: "the vault's result against holding", feedback: null },
          { agent: "nyx", value: 0.000012, basis: "opposed the move the council made anyway", feedback: null },
        ],
      },
    ],
  });
  assert.deepEqual(resultCell(tiny?.decisions[0], time), ["0.00%", "dim"]);
  const [, nyx, kit] = agentCards(tiny);
  assert.deepEqual([kit?.headline, kit?.tone], ["0 / 1", "dim"], "it did not beat holding, nor lose to it as shown");
  assert.match(kit?.line ?? "", / 0\.00% added up/);
  assert.deepEqual([nyx?.headline, nyx?.tone], ["1 / 1", "dim"]);
  assert.match(nyx?.line ?? "", / 0\.00% added up/);
});

test("agentCards: wins for Kit and Nyx, average accuracy for Lumen, newest entry linked", () => {
  const cards = agentCards(readScorerVault(BODY));
  const [lumen, nyx, kit] = cards;
  assert.equal(lumen?.headline, "80%");
  assert.equal(lumen?.entry?.agentId, "13", "the newest result without an entry falls back to an older one");
  assert.equal(nyx?.headline, "0 / 1");
  assert.equal(nyx?.tone, "coral");
  assert.equal(nyx?.entry, null);
  assert.equal(kit?.headline, "1 / 2");
  assert.equal(kit?.tone, "mint");
  assert.equal(kit?.entry?.agentId, "12", "newest scored first");
  const empty = agentCards(null);
  assert.deepEqual(
    empty.map((c) => [c.agent, c.headline]),
    [
      ["lumen", null],
      ["nyx", null],
      ["kit", null],
    ],
  );
});
