import assert from "node:assert/strict";
import { test } from "node:test";
import { type GoalRecord, type GoalStatus, goalState } from "@familiar/shared";
import { GOAL_MEASURE_MAX_AGE_MS, goalSignals } from "./signal.ts";

const NOW = Date.parse("2026-12-06T03:00:00Z");
const record: GoalRecord = {
  chain: "hedera-testnet",
  vault: "0x00000000000000000000000000000000000000aa",
  goal: { lossLimit: 0.03, pace: "calm", endToken: "token1" },
  previous: null,
  baseline: { amount0: "1000", amount1: "2000", price: 20, at: "2026-12-05T00:00:00Z" },
  at: "2026-12-05T00:00:00Z",
};
const measured = (behind: number, at = NOW): GoalStatus => {
  const used = behind / record.goal.lossLimit;
  return {
    vsHold: -behind,
    used,
    state: goalState(used),
    endToken: null,
    snapshotHash: "0x01",
    at: new Date(at).toISOString(),
  };
};
const ids = (behind: number) => goalSignals(record, measured(behind), NOW).map((s) => s.id);

test("goal signals: none without a goal; 80% of the limit and the limit itself turn on at their boundary", () => {
  assert.deepEqual(goalSignals(null, null, NOW), []);
  assert.deepEqual(ids(0), []);
  assert.deepEqual(ids(0.0239), []);
  // 80% of −3% is −2.4%: the boundary itself counts, as the council's goal-loss gate does.
  assert.deepEqual(ids(0.024), ["goal:80"]);
  assert.deepEqual(ids(0.0299), ["goal:80"]);
  // At the limit 80% stays on, so dropping back from the limit to 90% does not wake the council a second time.
  assert.deepEqual(ids(0.03), ["goal:80", "goal:limit"]);
  const texts = goalSignals(record, measured(0.031), NOW).map((s) => s.wakeOn);
  assert.deepEqual(texts, ["loss at 80% of limit", "loss at the −3% limit"]);
  for (const t of texts) assert.ok(t.length <= 60);
});

test("goal signals: a missing or old measure throws, so the wake check keeps what it had", () => {
  assert.throws(() => goalSignals(record, null, NOW), /not measured yet/);
  assert.deepEqual(
    goalSignals(record, measured(0.025, NOW - GOAL_MEASURE_MAX_AGE_MS), NOW).map((s) => s.id),
    ["goal:80"],
  );
  assert.throws(
    () => goalSignals(record, measured(0.025, NOW - GOAL_MEASURE_MAX_AGE_MS - 1), NOW),
    /last measured 3 min ago/,
  );
  assert.throws(() => goalSignals(record, { ...measured(0.025), at: "not a time" }, NOW), /last measured/);
});
