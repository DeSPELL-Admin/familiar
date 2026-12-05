import assert from "node:assert/strict";
import { test } from "node:test";
import type { GoalRecord } from "@familiar/shared";
import type { MeetingItem } from "./council-log.ts";
import { goalHcsLink, goalQuery, goalRefusalText, goalWiden, readGoalApplied, readGoalView } from "./goals.ts";

const record: GoalRecord = {
  chain: "hedera-testnet",
  vault: "0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E",
  goal: { lossLimit: 0.03, pace: "calm", endToken: "token0" },
  previous: null,
  baseline: { amount0: "1890000000000", amount1: "1000000000", price: 0.05, at: "2026-12-04T00:00:00.000Z" },
  at: "2026-12-04T00:00:00.000Z",
};
const rules = { thresholdMultiple: 3, meetingGapMin: 60, wakeAt: 0.024, stopAt: 0.03, prefer: "token0" };
const status = {
  vsHold: -0.008,
  used: 0.2667,
  state: "ok",
  endToken: { token: "token0", symbol: "HBAR", from: 41_200, to: 43_050, change: 0.045 },
  snapshotHash: "0xab",
  at: "2026-12-06T00:00:00.000Z",
};

test("goals: reads the server's answers and refuses anything else", () => {
  const set = readGoalApplied({ record, rules, status, hcs: "0.0.7@12", unchanged: false });
  assert.equal(set?.record.goal.pace, "calm");
  assert.equal(set?.status?.endToken?.symbol, "HBAR");
  assert.equal(readGoalApplied({ record, rules, status: null, hcs: null, unchanged: true })?.unchanged, true);
  assert.equal(
    readGoalApplied({ record: { ...record, goal: { lossLimit: 0.02 } }, rules, hcs: null, unchanged: false }),
    null,
  );
  assert.equal(readGoalApplied({ record, rules: { ...rules, prefer: "both" }, hcs: null, unchanged: false }), null);

  const view = readGoalView({
    chain: "hedera-testnet",
    vault: record.vault,
    record: null,
    status: null,
    rules,
    ready: false,
  });
  assert.deepEqual(view, { record: null, status: null, rules, ready: false });
  assert.equal(readGoalView({ record, status: { ...status, state: "fine" }, rules, ready: true }), null);
});

test("goals: the page passes only a known chain and an address on", () => {
  const q = (s: string) => goalQuery(new URLSearchParams(s));
  assert.equal(q(`chain=hedera-testnet&vault=${record.vault}`), `/goal?chain=hedera-testnet&vault=${record.vault}`);
  assert.equal(q(`chain=mainnet&vault=${record.vault}`), null);
  assert.equal(q("chain=hedera-testnet&vault=0x12"), null);
  assert.equal(
    q(`chain=hedera-testnet&vault=${record.vault}&x=../chat`),
    `/goal?chain=hedera-testnet&vault=${record.vault}`,
  );
});

test("goals: what the card says for each refusal, and the HCS link", () => {
  assert.equal(
    goalRefusalText({ status: 409, error: "a goal can only be tightened for now" }),
    "That loosens your goal — not available yet.",
  );
  assert.match(
    goalRefusalText({ status: 409, error: "the vault holds nothing yet; set a goal after the deposit" }),
    /after the deposit/,
  );
  assert.match(
    goalRefusalText({ status: 503, error: "the goal log is still being read; try again in a minute" }),
    /in a minute/,
  );
  assert.match(goalRefusalText({ status: 403, error: "not the owner" }), /did not take your session/);
  assert.match(
    goalRefusalText({ status: 404, error: "the server does not watch 0x… on hedera-testnet" }),
    /in a minute/,
  );
  assert.deepEqual(goalHcsLink("0.0.7@12"), {
    label: "HCS #12 · goal",
    url: "https://hashscan.io/testnet/topic/0.0.7",
  });
  assert.equal(goalHcsLink(null), null);
  assert.equal(goalHcsLink("javascript:alert(1)"), null);
});

test("goals: the widen offer comes from the last meeting only when it held for the goal", () => {
  const range = { tickLower: -480, tickUpper: 480 };
  const held = (blocks: string[]) =>
    ({
      kind: "held",
      id: "m-held",
      startedAt: "2026-12-06T00:00:00.000Z",
      decidedAt: "2026-12-06T00:01:00.000Z",
      tier: 1,
      logged: { entry: { id: "m-held", hold: { range, blocks } } },
    }) as unknown as MeetingItem;
  assert.deepEqual(goalWiden(held(["goal-loss"]), 60), {
    meetingId: "m-held",
    from: range,
    widen: { tickLower: -960, tickUpper: 960 },
  });
  assert.equal(goalWiden(held(["economics"]), 60), null);
  assert.equal(goalWiden(undefined, 60), null);

  const full = (action: string, widen: { tickLower: number; tickUpper: number } | null) =>
    ({
      kind: "full",
      id: "m-full",
      logged: {
        entry: {
          record: {
            id: "m-full",
            decision: { action, from: range, blocks: [{ id: "goal-loss" }] },
            goal: { widen },
          },
        },
      },
    }) as unknown as MeetingItem;
  assert.deepEqual(goalWiden(full("hold", { tickLower: -1020, tickUpper: 960 }), 60)?.widen, {
    tickLower: -1020,
    tickUpper: 960,
  });
  assert.equal(goalWiden(full("move", null), 60), null);
});
