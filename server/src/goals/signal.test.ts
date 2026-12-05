import assert from "node:assert/strict";
import { test } from "node:test";
import { type GoalRecord, type GoalStatus, goalRules, goalState, type Hex, presetById } from "@familiar/shared";
import type { VaultView } from "../collector/chain.ts";
import { buildSnapshot } from "../collector/snapshot.ts";
import { checkWake, newVaultMemory, type VaultMemory } from "../collector/wake.ts";
import { priceToSqrtPriceX96, priceToTick } from "../replayer/pool-math.ts";
import { GOAL_MEASURE_MAX_AGE_MS, goalSignalSource, goalSignals } from "./signal.ts";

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

// --- the goal signals in the wake check (DES-932 with DES-933) ----------------------------------------------------

const MIN = 60_000;
const T0 = Date.parse("2026-12-06T00:00:00Z");
const POOL_ID: Hex = `0x${"11".repeat(32)}`;
const snapshot = buildSnapshot({
  chain: "hedera-testnet",
  poolId: POOL_ID,
  blockNumber: 1,
  observedAtMs: T0,
  sqrtPriceX96: priceToSqrtPriceX96(0.05, 6, 8),
  tick: priceToTick(0.05, 6, 8),
  liquidity: 1n,
  price: 0.05,
  reference: { source: "chainlink", price: 0.05, at: "2026-12-06T00:00:00.000Z" },
  stats: { volume1hRatio: 1, volatility1hRatio: 1, volatility24h: 0.02 },
});
/** In range, its last move (and meeting) at T0, under a tier cooldown of an hour: longer than the meeting gap. */
const view: VaultView = {
  vault: record.vault,
  poolId: POOL_ID,
  hasRange: true,
  tickLower: priceToTick(0.045, 6, 8),
  tickUpper: priceToTick(0.055, 6, 8),
  tier: 2,
  tierCeiling: 2,
  lastMoveAt: T0 / 1000,
  cooldownSec: 3600,
  agent: "0x00000000000000000000000000000000000a9e17",
};

/** One wake check `minute` minutes after T0, with the vault `behind` holding as the book measured it then. */
function checkAt(memory: VaultMemory, minute: number, behind: number, gapMs?: number) {
  const now = T0 + minute * MIN;
  return checkWake({
    now,
    vault: view,
    snapshot,
    preset: presetById(2),
    memory,
    extra: goalSignals(record, measured(behind, now), now),
    ...(gapMs === undefined ? {} : { gapMs }),
  });
}

test("goal wake: once at 80%, once at the limit, again only after dropping back; never sooner than the 30-minute gap", () => {
  const memory = newVaultMemory(T0);
  memory.lastMeeting = { at: T0 };
  const met = (minute: number) => {
    memory.lastMeeting = { at: T0 + minute * MIN };
  };
  assert.deepEqual(checkAt(memory, 5, 0.01).reasons, []);
  // 80% of the −3% limit 10 minutes after the last meeting: it skips the tier cooldown but waits for the gap.
  let r = checkAt(memory, 10, 0.025);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(
    r.entries.map((e) => [e.kind, "gapMin" in e ? e.gapMin : null]),
    [["deferred", 30]],
  );
  assert.deepEqual(checkAt(memory, 29, 0.025).reasons, []);
  r = checkAt(memory, 30, 0.025);
  assert.deepEqual(r.reasons, ["goal"]);
  assert.equal(r.wakeOn, "loss at 80% of limit");
  assert.deepEqual(r.signals, ["goal:80"]);
  met(30);
  // Still past 80%: no second wake for it.
  assert.deepEqual(checkAt(memory, 45, 0.026).reasons, []);
  // The limit 20 minutes after that meeting: it waits for the gap too.
  assert.deepEqual(checkAt(memory, 50, 0.031).reasons, []);
  r = checkAt(memory, 60, 0.031);
  assert.deepEqual(r.reasons, ["goal"]);
  assert.equal(r.wakeOn, "loss at the −3% limit");
  assert.deepEqual(r.signals, ["goal:80", "goal:limit"]);
  met(60);
  // Back under the limit, still past 80%, then at the limit again past the gap: the limit wakes again.
  assert.deepEqual(checkAt(memory, 70, 0.028).reasons, []);
  r = checkAt(memory, 95, 0.031);
  assert.deepEqual(r.reasons, ["goal"]);
  assert.equal(r.wakeOn, "loss at the −3% limit");
  met(95);
  // Below 80%, then past it again: 80% wakes again.
  assert.deepEqual(checkAt(memory, 100, 0.01).reasons, []);
  assert.deepEqual(checkAt(memory, 130, 0.025).reasons, ["goal"]);
});

test("goal wake: on the calm pace the gap is an hour", () => {
  const gapMs = goalRules(record.goal).meetingGapMin * MIN;
  assert.equal(gapMs, 60 * MIN);
  const memory = newVaultMemory(T0);
  memory.lastMeeting = { at: T0 };
  const r = checkAt(memory, 10, 0.025, gapMs);
  assert.deepEqual(
    r.entries.map((e) => [e.kind, "gapMin" in e ? e.gapMin : null]),
    [["deferred", 60]],
  );
  assert.deepEqual(checkAt(memory, 59, 0.025, gapMs).reasons, []);
  assert.deepEqual(checkAt(memory, 60, 0.025, gapMs).reasons, ["goal"]);
});

test("goal signal source: reads the book by the vault's address; throws while the book is still reading the topic", async () => {
  const asked: string[] = [];
  const book = {
    ready: true,
    current: (chain: string, vault: string) => {
      asked.push(`${chain} ${vault}`);
      return record;
    },
    status: () => measured(0.025),
  };
  const source = goalSignalSource(book, () => NOW);
  const signals = await source("hedera-testnet", view, snapshot);
  assert.deepEqual(
    signals.map((s) => [s.id, s.reason, s.on, s.ignoresCooldown]),
    [
      ["goal:80", "goal", true, true],
      ["goal:limit", "goal", false, true],
    ],
  );
  assert.deepEqual(asked, [`hedera-testnet ${record.vault}`]);
  book.ready = false;
  assert.throws(() => source("hedera-testnet", view, snapshot), /still reading the topic/);
});
