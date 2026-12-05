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
const on = (signals: { id: string; on: boolean }[]) => signals.filter((s) => s.on).map((s) => s.id);
const ids = (behind: number) => on(goalSignals(record, measured(behind), NOW));

test("goal signals: off without a goal; 80% of the limit and the limit itself turn on at their boundary", () => {
  // Without a goal both are reported off, so a goal removed or never set clears what the wake check remembered.
  assert.deepEqual(
    goalSignals(null, null, NOW).map((s) => [s.id, s.on]),
    [
      ["goal:80", false],
      ["goal:limit", false],
    ],
  );
  assert.deepEqual(ids(0), []);
  assert.deepEqual(ids(0.0239), []);
  // 80% of −3% is −2.4%: the boundary itself counts, as the council's goal-loss gate does.
  assert.deepEqual(ids(0.024), ["goal:80"]);
  assert.deepEqual(ids(0.0299), ["goal:80"]);
  // At the limit 80% stays on, so dropping back from the limit to 90% does not wake the council a second time.
  assert.deepEqual(ids(0.03), ["goal:80", "goal:limit"]);
  // Off signals are reported too: the wake check needs the "off" to wake again after the loss comes back.
  assert.deepEqual(
    goalSignals(record, measured(0.01), NOW).map((s) => [s.id, s.on]),
    [
      ["goal:80", false],
      ["goal:limit", false],
    ],
  );
  const over = goalSignals(record, measured(0.031), NOW);
  assert.deepEqual(
    over.map((s) => s.wakeOn),
    ["loss at 80% of limit", "loss at the −3% limit"],
  );
  for (const s of over) assert.ok(s.wakeOn.length <= 60);
  assert.equal(over[0]?.detail, "goal: 3.10% behind holding, 103% of the −3% limit");
});

test("goal signals: a missing or old measure throws, so the wake check keeps what it had", () => {
  assert.throws(() => goalSignals(record, null, NOW), /not measured yet/);
  assert.deepEqual(on(goalSignals(record, measured(0.025, NOW - GOAL_MEASURE_MAX_AGE_MS), NOW)), ["goal:80"]);
  assert.throws(
    () => goalSignals(record, measured(0.025, NOW - GOAL_MEASURE_MAX_AGE_MS - 1), NOW),
    /last measured 3 min ago/,
  );
  assert.throws(() => goalSignals(record, { ...measured(0.025), at: "not a time" }, NOW), /last measured/);
});
