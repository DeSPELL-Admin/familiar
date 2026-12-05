import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionQuery, mentionRows, splitMention } from "./mention.ts";

test("mentionQuery: an @ being typed at the start of the line, until a space follows the name", () => {
  assert.equal(mentionQuery("@"), "");
  assert.equal(mentionQuery("@Ny"), "ny");
  assert.equal(mentionQuery("  @k"), "k");
  assert.equal(mentionQuery("@Nyx "), null);
  assert.equal(mentionQuery("why @nyx"), null);
  assert.equal(mentionQuery(""), null);
});

test("mentionRows filters the picker by the typed start of the name", () => {
  assert.deepEqual(
    mentionRows("").map((r) => r.agent),
    ["lumen", "nyx", "kit"],
  );
  assert.deepEqual(
    mentionRows("n").map((r) => r.agent),
    ["nyx"],
  );
  assert.deepEqual(mentionRows("x"), []);
});

test("splitMention: a known agent named first is the addressee; anything else is all text", () => {
  assert.deepEqual(splitMention("@Nyx why did you oppose?"), { to: "nyx", text: "why did you oppose?" });
  assert.deepEqual(splitMention("@lumen, what do you see?"), { to: "lumen", text: "what do you see?" });
  assert.deepEqual(splitMention(" @KIT: move now"), { to: "kit", text: "move now" });
  assert.deepEqual(splitMention("@bob hi"), { to: null, text: "@bob hi" });
  assert.deepEqual(splitMention("ask @nyx why"), { to: null, text: "ask @nyx why" });
  assert.deepEqual(splitMention("@Nyx"), { to: null, text: "@Nyx" });
});
