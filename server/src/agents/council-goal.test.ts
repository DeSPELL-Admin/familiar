import assert from "node:assert/strict";
import { test } from "node:test";
import type { GoalRecord, VaultGoal } from "@familiar/shared";
import { toRaw } from "../goals/book.ts";
import { goalReading } from "../goals/reading.ts";
import { Council } from "./council.ts";
import { demoModel } from "./fake.ts";
import { NOW, type Scenario, trendMove, VAULT, WIDTH } from "./scenarios.ts";
import { widenRange } from "./tools.ts";

/**
 * A goal whose baseline puts the scenario's vault `behind` (0.025 = 2.5%) behind just holding at the snapshot price:
 * the baseline keeps the vault's token0 and holds enough token1 for that gap.
 */
async function goalFor(s: Scenario, goal: VaultGoal, behind: number): Promise<GoalRecord> {
  const ports = s.world.ports();
  const { chain } = s.request.snapshot;
  const vault = await ports.vaults.read(chain, VAULT);
  const info = await ports.pools.info(chain, vault.poolId);
  const now = goalReading(vault, info, s.request.snapshot);
  const value = now.amount0 * now.price + now.amount1;
  const hold = value / (1 - behind);
  return {
    chain,
    vault: VAULT,
    goal,
    previous: null,
    baseline: {
      amount0: toRaw(now.amount0, info.decimals0),
      amount1: toRaw(hold - now.amount0 * now.price, info.decimals1),
      price: now.price,
      at: new Date(NOW - 86_400_000).toISOString(),
    },
    at: new Date(NOW - 86_400_000).toISOString(),
  };
}

const meet = (s: Scenario, goal: GoalRecord | null) =>
  new Council({ ports: s.world.ports(), model: demoModel(), now: () => NOW }).meet({ ...s.request, goal });

const normal: VaultGoal = { lossLimit: 0.03, pace: "normal", endToken: "any" };

test("council goal: without a goal the record has none; a goal under 80% of its limit leaves the move as it was", async () => {
  const plain = await meet(trendMove(), null);
  assert.equal(plain.decision.action, "move");
  assert.equal("goal" in plain, false);
  assert.equal(
    plain.toolCalls.some((c) => c.tool === "goal_status"),
    false,
  );

  const s = trendMove();
  const record = await meet(s, await goalFor(s, normal, 0.01));
  assert.equal(record.decision.action, "move");
  assert.equal(record.decision.candidate, plain.decision.candidate);
  const gate = record.nyx.gates.find((g) => g.id === "goal-loss");
  assert.equal(gate?.passed, true);
  assert.equal(record.goal?.status?.state, "ok");
  assert.ok(Math.abs((record.goal?.status?.vsHold ?? 0) + 0.01) < 1e-6);
  assert.equal(record.goal?.widen, null);
  // The gate's numbers are facts of Nyx's goal_status call.
  const call = record.toolCalls.find((c) => c.tool === "goal_status");
  assert.equal(call?.agent, "nyx");
  for (const id of gate?.facts ?? []) assert.equal(record.facts.find((f) => f.id === id)?.tool, "goal_status");
});

test("council goal: a calm goal raises every move's bar to 3x its cost (or 0.1% of the vault)", async () => {
  const s = trendMove();
  const record = await meet(s, await goalFor(s, { ...normal, pace: "calm" }, 0));
  const moves = record.candidates.filter((c) => c.id !== "hold");
  assert.ok(moves.length > 0);
  for (const c of moves) {
    const vault = record.facts.find((f) => f.label === `${c.id}: vault value`)?.value ?? 0;
    const expected = Math.max(3 * c.moveCost.value, 0.001 * vault);
    assert.ok(Math.abs(c.threshold.value - expected) < 1e-9, `${c.id}: ${c.threshold.value} vs ${expected}`);
  }
  const economics = record.toolCalls.find(
    (c) => c.tool === "move_economics" && c.input && JSON.stringify(c.input).includes("spot"),
  );
  assert.ok(economics && JSON.stringify(economics.input).includes('"thresholdMultiple":3'));
});

test("council goal: from 80% of the loss limit the vault holds and the owner is offered ±10% on the same center", async () => {
  const s = trendMove();
  const record = await meet(s, await goalFor(s, normal, 0.025));
  assert.equal(record.decision.action, "hold");
  assert.equal(record.decision.route, "none");
  const block = record.decision.blocks.find((g) => g.id === "goal-loss");
  assert.ok(block);
  assert.equal(block.candidate, null);
  assert.match(block.reason, /offer you a wider range to sign/);
  assert.equal(record.goal?.status?.state, "near");
  const widen = record.goal?.widen;
  assert.ok(widen);
  const from = record.decision.from;
  assert.ok(widen.tickUpper - widen.tickLower > WIDTH);
  // Same center, within one tick spacing (the edges snap outward).
  const center = (r: { tickLower: number; tickUpper: number }) => (r.tickLower + r.tickUpper) / 2;
  assert.ok(Math.abs(center(widen) - center(from)) <= 60);
  // About ±10% in price: 1.0001^(half width) ≈ 1.1.
  assert.ok(Math.abs(1.0001 ** ((widen.tickUpper - widen.tickLower) / 2) - 1.1) < 0.01);

  const over = trendMove();
  const stopped = await meet(over, await goalFor(over, normal, 0.031));
  assert.equal(stopped.decision.action, "hold");
  assert.equal(stopped.goal?.status?.state, "over");
  assert.match(stopped.decision.blocks.find((g) => g.id === "goal-loss")?.reason ?? "", /every move stops/);
});

test("widen range: ±10% around the same center, snapped out to the spacing; none when it is that wide already", () => {
  const wide = widenRange({ tickLower: -480, tickUpper: 480 }, 60);
  assert.deepEqual(wide, { tickLower: -960, tickUpper: 960 });
  assert.equal(widenRange({ tickLower: -1200, tickUpper: 1200 }, 60), null);
  const off = widenRange({ tickLower: 100, tickUpper: 300 }, 10);
  assert.deepEqual(off, { tickLower: -760, tickUpper: 1160 });
});
