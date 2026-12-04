import assert from "node:assert/strict";
import { test } from "node:test";
import { createCardMemory } from "./card-memory.ts";

test("a card's state outlives the card: the next card for the same request sees it and hears changes", () => {
  const memory = createCardMemory<"sign" | "fit", string, { to: number }>();
  assert.deepEqual(memory.get("sig_a"), { busy: null, note: null, fit: null });
  // The first card asks for the shrunk move and starts a send.
  memory.set("sig_a", { fit: { to: 5 } });
  memory.set("sig_a", { busy: "sign" });
  // It unmounts; the card in the meeting mounts and listens.
  let heard = 0;
  const off = memory.subscribe("sig_a", () => heard++);
  assert.deepEqual(memory.get("sig_a"), { busy: "sign", note: null, fit: { to: 5 } });
  // The send started by the first card ends.
  memory.set("sig_a", { busy: null, note: "done" });
  assert.equal(heard, 1);
  assert.deepEqual(memory.get("sig_a"), { busy: null, note: "done", fit: { to: 5 } });
  assert.deepEqual(memory.get("sig_b"), { busy: null, note: null, fit: null }, "other requests are apart");
  off();
  memory.set("sig_a", { note: null });
  assert.equal(heard, 1, "no word after unsubscribing");
});

test("the same state object comes back until it changes (a stable snapshot for React)", () => {
  const memory = createCardMemory<string, string, number>();
  assert.equal(memory.get("x"), memory.get("x"));
  memory.set("x", { fit: 1 });
  const first = memory.get("x");
  assert.equal(memory.get("x"), first);
  memory.set("x", { fit: 2 });
  assert.notEqual(memory.get("x"), first);
});
