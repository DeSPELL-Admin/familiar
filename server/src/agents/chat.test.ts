import assert from "node:assert/strict";
import { test } from "node:test";
import { routeMessage } from "./chat.ts";

test("questions stay questions", () => {
  for (const text of [
    "Why didn't you move?",
    "왜 안 옮겼어?",
    "지금 옮겨도 돼?",
    "should you move now?",
    "how much did we earn today",
    "what is my range",
    "Why did my tier go down?",
    "Should I lower my tier?",
    "What happens if I raise the tier",
    "티어를 낮추면 어떻게 돼",
    "단계 내려도 돼",
    "왜 옮겨",
    "lower my tier to 5",
    "티어를 7로 내려",
    "Don't move now.",
    "do not rebalance now",
    "never lower my tier",
    "Stop, don't move it",
    "옮기지 마",
    "지금 옮기지 말고 기다려",
    "단계 내리지 마",
    "안 옮겨도 돼",
    'He said "move now" earlier',
    "「지금 옮겨」라고 하면 뭐가 돼",
    // Not instructions: a maybe, a suggestion, a curly apostrophe, a full-width question mark, extra words.
    "I might move now.",
    "We should move now",
    "Don\u2019t move now.",
    "maybe move it later",
    "move it after the cooldown",
    "지금 옮겨？",
    "나중에 옮겨",
    "lower my tier when the price calms down",
    "단계를 내릴지 고민 중",
    "1로 내려",
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "question" }, text);
  }
});

test("requests to act open a meeting", () => {
  for (const text of [
    "지금 옮겨",
    "지금 옮겨줘",
    "당장 재조정해",
    "옮겨 주세요",
    "move now",
    "Rebalance now please",
    "move it",
    "Move now.",
    "please rebalance the range now!",
    "지금 구간 옮겨줘",
    "바로 이동해 주세요",
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "action" }, text);
  }
});

test("tier changes are routed without a meeting, with the target tier when given", () => {
  assert.deepEqual(routeMessage("단계 내려"), { kind: "lower-tier", toTier: null });
  assert.deepEqual(routeMessage("1단계로 내려 줘"), { kind: "lower-tier", toTier: 1 });
  assert.deepEqual(routeMessage("lower my tier to tier 0"), { kind: "lower-tier", toTier: 0 });
  assert.deepEqual(routeMessage("lower my tier to 0"), { kind: "lower-tier", toTier: 0 });
  assert.deepEqual(routeMessage("drop the tier to zero"), { kind: "lower-tier", toTier: 0 });
  assert.deepEqual(routeMessage("티어를 0으로 내려"), { kind: "lower-tier", toTier: 0 });
  assert.deepEqual(routeMessage("단계 올려"), { kind: "raise-tier", toTier: null });
  assert.deepEqual(routeMessage("raise the tier to Tier 3"), { kind: "raise-tier", toTier: 3 });
  assert.deepEqual(routeMessage("단계를 1로 낮춰 주세요"), { kind: "lower-tier", toTier: 1 });
  assert.deepEqual(routeMessage("Lower my tier."), { kind: "lower-tier", toTier: null });
});

test("a wish about the goal becomes a goal card, only in the careful direction; a question or negation stays one", () => {
  const goal = (careful: boolean, end: "stack" | "keep" | null, named: "HBAR" | "ETH" | null = null) => ({
    kind: "goal",
    careful,
    end,
    named,
  });
  assert.deepEqual(routeMessage("Be careful this week"), goal(true, null));
  assert.deepEqual(routeMessage("play it safe for a while."), goal(true, null));
  assert.deepEqual(routeMessage("Move less, I'm traveling"), goal(true, null));
  assert.deepEqual(routeMessage("이번 주는 조심해 줘"), goal(true, null));
  assert.deepEqual(routeMessage("Stack HBAR"), goal(false, "stack", "HBAR"));
  assert.deepEqual(routeMessage("keep my eth"), goal(false, "stack", "ETH"));
  assert.deepEqual(routeMessage("I'd rather keep dollars"), goal(false, "keep"));
  assert.deepEqual(routeMessage("Be careful and keep USDC"), goal(true, "keep"));
  assert.deepEqual(routeMessage("USDC로 남겨 줘"), goal(false, "keep"));
  // Both tokens is no clear wish about the end token.
  assert.deepEqual(routeMessage("be careful, keep HBAR and keep USDC"), goal(true, null));
  // A remark that only mentions the words is not a wish.
  for (const text of [
    "The market looks calm today.",
    "I hold ETH.",
    "Nice, more ETH for me",
    "Good job being conservative.",
    "You were careful last time",
    "시장이 조용하고 천천히 움직이네",
    "HBAR 많이 모았네",
    // A wish the other way is never read as careful: tightening cannot be undone this round.
    "Be less careful",
    "be less conservative",
    "덜 조심해",
    "Be more aggressive, less calm",
    "Don't be so careful, be bolder",
    "Play it safe? No, be braver",
    "덜 안전하게 해",
    "덜 천천히 해 줘",
    "Be less overly careful",
    "Move less carefully",
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "question" }, text);
  }
  for (const text of [
    "Should we be careful this week?",
    "Don't be so careful",
    "be bolder",
    "take more risk",
    "왜 조심해?",
    "Can you stack HBAR?",
    'She said "be careful"',
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "question" }, text);
  }
});
