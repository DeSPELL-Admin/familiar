import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BASE_RULES,
  describeGoal,
  endTokenLabel,
  type GoalRecord,
  goalChips,
  goalLoosens,
  goalRules,
  goalState,
  isVaultGoal,
  type VaultGoal,
} from "./goal.ts";
import { encodeEntry, goalEntry, parseEntry } from "./hcs.ts";

const careful: VaultGoal = { lossLimit: 0.03, pace: "calm", endToken: "token0" };
const symbols = { token0: "HBAR", token1: "USDC" };

test("goal rules: no goal keeps the council as it was; a calm goal raises the bar and the gap", () => {
  assert.deepEqual(goalRules(null), BASE_RULES);
  assert.deepEqual(goalRules(careful), {
    thresholdMultiple: 3,
    meetingGapMin: 60,
    wakeAt: 0.03 * 0.8,
    stopAt: 0.03,
    prefer: "token0",
  });
  const normal = goalRules({ lossLimit: 0.05, pace: "normal", endToken: "any" });
  assert.equal(normal.thresholdMultiple, 2);
  assert.equal(normal.meetingGapMin, 30);
  assert.equal(normal.prefer, null);
});

test("goal state: 80% of the limit is near, the limit itself is over", () => {
  assert.equal(goalState(0), "ok");
  assert.equal(goalState(0.79), "ok");
  assert.equal(goalState(0.8), "near");
  assert.equal(goalState(0.99), "near");
  assert.equal(goalState(1), "over");
  assert.equal(goalState(1.4), "over");
});

test("goal loosens: a larger loss limit, calm to normal, or dropping the goal; the end token never", () => {
  assert.deepEqual(goalLoosens(null, careful), []);
  assert.deepEqual(goalLoosens(null, null), []);
  assert.deepEqual(goalLoosens(careful, null), ["goal"]);
  assert.deepEqual(goalLoosens(careful, { ...careful, lossLimit: 0.01 }), []);
  assert.deepEqual(goalLoosens(careful, { ...careful, lossLimit: 0.05 }), ["lossLimit"]);
  assert.deepEqual(goalLoosens(careful, { ...careful, pace: "normal" }), ["pace"]);
  assert.deepEqual(goalLoosens(careful, { ...careful, endToken: "token1" }), []);
  assert.deepEqual(goalLoosens({ ...careful, pace: "normal" }, careful), []);
  assert.deepEqual(goalLoosens(careful, { lossLimit: 0.05, pace: "normal", endToken: "any" }), ["lossLimit", "pace"]);
});

test("goal shape: only the three fields with listed values", () => {
  assert.equal(isVaultGoal(careful), true);
  assert.equal(isVaultGoal({ ...careful, lossLimit: 0.02 }), false);
  assert.equal(isVaultGoal({ ...careful, pace: "fast" }), false);
  assert.equal(isVaultGoal({ ...careful, endToken: "HBAR" }), false);
  assert.equal(isVaultGoal({ ...careful, until: "2026-12-13" }), false);
  assert.equal(isVaultGoal(null), false);
  assert.equal(isVaultGoal([careful]), false);
});

test("goal card lines: one per agent, the old rule only where it changed", () => {
  assert.deepEqual(describeGoal(null, careful, symbols), [
    { agent: "nyx", now: "Hold when the loss nears −3% vs. holding", was: "No loss limit vs. holding" },
    {
      agent: "kit",
      now: "Meet at most hourly; move only if gain ≥ 3× cost",
      was: "Meet at most every 30 min; move only if gain ≥ 2× cost",
    },
    { agent: "lumen", now: "When gains tie, prefer ranges that stack HBAR", was: "Pick the best score" },
  ]);
  const tighter = describeGoal(careful, { ...careful, lossLimit: 0.01 }, symbols);
  assert.equal(tighter[0]?.now, "Hold when the loss nears −1% vs. holding");
  assert.equal(tighter[0]?.was, "Hold when the loss nears −3% vs. holding");
  assert.equal(tighter[1]?.was, null);
  assert.equal(tighter[2]?.was, null);
  assert.deepEqual(goalChips(careful, symbols), ["−3% vs. holding", "Calm", "Stack HBAR"]);
  assert.deepEqual(goalChips({ lossLimit: 0.01, pace: "normal", endToken: "token1" }, symbols), [
    "−1% vs. holding",
    "Normal",
    "Keep USDC",
  ]);
  // By what the token is, not where it sits: Hedera's pool has USDC as token0 and HBAR as token1.
  const hedera = { token0: "USDC", token1: "HBAR" };
  const stackHbar: VaultGoal = { ...careful, endToken: "token1" };
  assert.deepEqual(goalChips(stackHbar, hedera), ["−3% vs. holding", "Calm", "Stack HBAR"]);
  assert.equal(describeGoal(null, stackHbar, hedera)[2]?.now, "When gains tie, prefer ranges that stack HBAR");
  assert.equal(goalChips({ ...careful, endToken: "token0" }, hedera)[2], "Keep USDC");
  assert.equal(endTokenLabel("tUSDC"), "Keep tUSDC");
  assert.equal(endTokenLabel("WETH"), "Stack WETH");
});

test("goal entry: goes to HCS and reads back; a malformed one is skipped", () => {
  const record: GoalRecord = {
    chain: "hedera-testnet",
    vault: "0x92c8000000000000000000000000000000000001",
    goal: careful,
    previous: null,
    baseline: {
      amount0: "18900000000000000000000",
      amount1: "1000000000",
      price: 0.0503,
      at: "2026-12-06T01:00:00.000Z",
    },
    at: "2026-12-06T01:00:00.000Z",
  };
  const entry = goalEntry(record);
  assert.equal(entry.id, `goal:hedera-testnet:${record.vault}:2026-12-06T01:00:00.000Z`);
  assert.deepEqual(parseEntry(encodeEntry(entry)), entry);
  const broken = (goal: Record<string, unknown>) =>
    parseEntry(new TextEncoder().encode(JSON.stringify({ ...entry, goal: { ...record, ...goal } })));
  assert.equal(broken({ goal: { ...careful, lossLimit: 0.5 } }), null);
  assert.equal(broken({ previous: { pace: "calm" } }), null);
  assert.equal(broken({ baseline: { ...record.baseline, amount0: "-1" } }), null);
  assert.equal(broken({ vault: "0x0000000000000000000000000000000000000002" }), null);
});
