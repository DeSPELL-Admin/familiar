import assert from "node:assert/strict";
import { test } from "node:test";
import { addressOf, type GoalCardStatus, withGoalCard } from "./group-chat.ts";

test("group chat: a typed @name wins over the chip; without either the line is for the whole council", () => {
  assert.deepEqual(addressOf("@Lumen what is the market doing?", "nyx"), {
    to: "lumen",
    text: "what is the market doing?",
  });
  assert.deepEqual(addressOf("why did you oppose?", "nyx"), { to: "nyx", text: "why did you oppose?" });
  assert.deepEqual(addressOf("Why did we hold?", null), { to: null, text: "Why did we hold?" });
  // An unknown name is the owner's own words, kept as typed.
  assert.deepEqual(addressOf("@bob hi", null), { to: null, text: "@bob hi" });
});

test("group chat: a new goal card retires the waiting ones and leaves an applied one as it is", () => {
  type Item = { key: string; kind: "goal"; status: GoalCardStatus } | { key: string; kind: "user" };
  const items: Item[] = [
    { key: "a", kind: "goal", status: "applied" },
    { key: "u", kind: "user" },
    { key: "b", kind: "goal", status: "waiting" },
  ];
  const next = withGoalCard<Item>(items, { key: "c", kind: "goal", status: "waiting" });
  assert.deepEqual(
    next.map((x) => [x.key, "status" in x ? x.status : null]),
    [
      ["a", "applied"],
      ["u", null],
      ["b", "replaced"],
      ["c", "waiting"],
    ],
  );
});
