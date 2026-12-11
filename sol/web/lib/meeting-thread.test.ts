import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentTurn, MeetingRecord } from "./api-types.ts";
import { meetingSteps, newMeetingIds, replayRead, turnsOf, typingMs, wakeChip } from "./meeting-thread.ts";

const turn = (agent: AgentTurn["agent"], text: string, job: AgentTurn["job"] = null): AgentTurn => ({
  agent,
  job,
  text,
  template: "",
  model: "claude-haiku-5-5",
});

describe("meetingSteps (DES-1045)", () => {
  it("keeps the order the agents spoke in and hangs the card under Kit's line", () => {
    const steps = meetingSteps([
      turn("lumen", "range-bound"),
      turn("nyx", "too small", "hedge"),
      turn("kit", "we hold"),
    ]);
    assert.deepEqual(
      steps.map((s) => [s.agent, s.job, s.text, s.card]),
      [
        ["lumen", null, "range-bound", false],
        ["nyx", "hedge", "too small", false],
        ["kit", null, "we hold", true],
      ],
    );
  });

  it("puts the card under Kit's line when Kit speaks twice and last", () => {
    const steps = meetingSteps([turn("kit", "first"), turn("nyx", "objects"), turn("kit", "settled")]);
    assert.deepEqual(
      steps.map((s) => s.card),
      [false, false, true],
    );
  });

  it("keeps the card after the last line when Nyx answers Kit last", () => {
    const steps = meetingSteps([turn("lumen", "range-bound"), turn("kit", "we swap"), turn("nyx", "I object")]);
    assert.deepEqual(
      steps.map((s) => [s.agent, s.text, s.card]),
      [
        ["lumen", "range-bound", false],
        ["kit", "we swap", false],
        ["nyx", "I object", false],
        ["kit", null, true],
      ],
    );
  });

  it("ends with Kit and the card alone when Kit has no line", () => {
    const steps = meetingSteps([turn("lumen", "range-bound"), turn("nyx", "fine")]);
    assert.equal(steps.length, 3);
    assert.deepEqual(steps[2], { key: "kit-card", agent: "kit", job: null, text: null, card: true });
    assert.deepEqual(meetingSteps([]), [{ key: "kit-card", agent: "kit", job: null, text: null, card: true }]);
  });

  it("gives every line its own key", () => {
    const keys = meetingSteps([turn("lumen", "a"), turn("lumen", "a"), turn("kit", "b")]).map((s) => s.key);
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe("turnsOf", () => {
  const record = { id: "m-2", turns: [turn("kit", "hold")] } as unknown as MeetingRecord;
  it("reads the turns of this meeting's record only", () => {
    assert.equal(turnsOf(record, "m-2").length, 1);
    assert.deepEqual(turnsOf(record, "m-1"), []);
    assert.deepEqual(turnsOf(null, "m-2"), []);
  });
  it("reads no turns from a record kept without them", () => {
    assert.deepEqual(turnsOf({ id: "m-2" } as unknown as MeetingRecord, "m-2"), []);
  });
});

describe("typingMs", () => {
  it("types a longer line longer, up to a second and a half", () => {
    assert.equal(typingMs(null), 520);
    assert.equal(typingMs("x".repeat(100)), 920);
    assert.equal(typingMs("x".repeat(1000)), 1500);
  });
});

describe("wakeChip", () => {
  it("names a price, outside or goal wake, and the owner's ask plainly", () => {
    assert.deepEqual(wakeChip({ reason: "near-edge", detail: "price 0.4% from the lower edge" }), {
      kind: "price",
      text: "Woke on: price 0.4% from the lower edge",
    });
    assert.deepEqual(wakeChip({ reason: "out-of-range", detail: "price left the range" })?.kind, "price");
    assert.deepEqual(wakeChip({ reason: "outside", detail: "open interest +24% in 1h" }), {
      kind: "out",
      text: "Woke on: open interest +24% in 1h",
    });
    assert.deepEqual(wakeChip({ reason: "owner", detail: "The owner asked in the chat to move now" }), {
      kind: "chat",
      text: "You asked in the chat",
    });
    assert.deepEqual(wakeChip({ reason: "goal", detail: "goal: 0.62% behind holding, 62% of the −1% limit" }), {
      kind: "goal",
      text: "Goal check: 0.62% behind holding, 62% of the −1% limit",
    });
    assert.deepEqual(wakeChip({ reason: "goal", detail: "" }), { kind: "goal", text: "Goal check" });
  });
  it("gives a regular meeting and the vault's first a grey chip with the agent's words", () => {
    assert.deepEqual(wakeChip({ reason: "scheduled", detail: "Regular meeting, every 60 min" }), {
      kind: "plain",
      text: "Regular meeting, every 60 min",
    });
    assert.deepEqual(wakeChip({ reason: "new-vault", detail: "First meeting for this vault" }), {
      kind: "plain",
      text: "First meeting for this vault",
    });
  });
});

describe("newMeetingIds", () => {
  it("finds nothing before the first read", () => {
    assert.deepEqual(newMeetingIds(null, [{ id: "a" }]), []);
  });
  it("finds the meetings that came after the first read", () => {
    const known = new Set(["a", "b"]);
    assert.deepEqual(newMeetingIds(known, [{ id: "c" }, { id: "a" }, { id: "b" }]), ["c"]);
    assert.deepEqual(newMeetingIds(known, [{ id: "a" }, { id: "b" }]), []);
  });
});

describe("replayRead (DES-1046)", () => {
  it("plays the lines already read", () => {
    assert.equal(replayRead(true, "ok"), "play");
  });
  it("waits for the screen's own first read instead of reading the meeting a second time", () => {
    assert.equal(replayRead(false, "loading"), "wait");
  });
  it("reads once itself after the screen's read failed", () => {
    assert.equal(replayRead(false, "offline"), "read");
    assert.equal(replayRead(false, "missing"), "read");
  });
  it("reads once itself when what was read is not this meeting", () => {
    assert.equal(replayRead(false, "ok"), "read");
  });
});
