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
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "action" }, text);
  }
});

test("tier changes are routed without a meeting, with the target tier when given", () => {
  assert.deepEqual(routeMessage("단계 내려"), { kind: "lower-tier", toTier: null });
  assert.deepEqual(routeMessage("1단계로 내려 줘"), { kind: "lower-tier", toTier: 1 });
  assert.deepEqual(routeMessage("lower my tier to tier 0"), { kind: "lower-tier", toTier: 0 });
  assert.deepEqual(routeMessage("단계 올려"), { kind: "raise-tier", toTier: null });
  assert.deepEqual(routeMessage("raise the tier to Tier 3"), { kind: "raise-tier", toTier: 3 });
});
