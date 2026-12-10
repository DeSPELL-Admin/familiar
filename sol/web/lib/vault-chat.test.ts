import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatTurn } from "./council-chat.ts";
import { askProblemText, chatRefreshMs, chatRows, lineProblem, mergeTurns, RUNNING_MS } from "./vault-chat.ts";

const turn = (id: string, over: Partial<ChatTurn> = {}): ChatTurn => ({
  id,
  vault: "V",
  askedAt: `2026-12-10T06:0${id.slice(-1)}:00.000Z`,
  question: `q ${id}`,
  kind: "question",
  agent: "kit",
  to: null,
  status: "answered",
  answer: `a ${id}`,
  cites: [],
  meetingId: null,
  model: "m",
  ...over,
});

describe("the turns the vault screen shows", () => {
  it("adds the turns this screen sent to the chat as read, oldest first", () => {
    const shown = mergeTurns([turn("t1"), turn("t3")], [turn("t2")]);
    assert.deepEqual(
      shown.map((t) => t.id),
      ["t1", "t2", "t3"],
    );
  });

  it("keeps an answer a read that started before it would take away", () => {
    const running = turn("t1", { status: "running", answer: "", updatedAt: "2026-12-10T06:01:00.000Z" });
    const answered = turn("t1", { updatedAt: "2026-12-10T06:01:05.000Z" });
    assert.equal(mergeTurns([running], [answered])[0]?.status, "answered");
    assert.equal(mergeTurns([answered], [running])[0]?.status, "answered");
  });

  it("shows the later of two finished copies", () => {
    const early = turn("t1", { status: "failed", answer: "x", updatedAt: "2026-12-10T06:01:01.000Z" });
    const late = turn("t1", { updatedAt: "2026-12-10T06:01:09.000Z" });
    assert.equal(mergeTurns([late], [early])[0]?.answer, "a t1");
  });
});

describe("how often the chat is read again", () => {
  it("is every 3 s while a turn runs, the screen's pace otherwise", () => {
    assert.equal(chatRefreshMs([turn("t1")], 30_000), 30_000);
    assert.equal(chatRefreshMs([turn("t1"), turn("t2", { status: "running" })], 30_000), RUNNING_MS);
    assert.equal(chatRefreshMs([turn("t2", { status: "running" })], 1000), 1000);
  });
});

describe("what Kit says about a line that didn't go through", () => {
  const no = (status: number, error = "x", extra = {}) => askProblemText({ ok: false, status, error, ...extra });

  it("says nothing was sent when Phantom didn't sign or the page couldn't reach the council", () => {
    assert.match(no(0, "not_signed"), /Phantom didn’t sign/);
    assert.match(no(0, "unreachable"), /couldn’t reach/);
  });

  it("names each refusal", () => {
    assert.match(no(400, "write 1 to 500 characters"), /couldn’t take that line: write 1 to 500 characters\./);
    assert.match(no(401, "sign_in"), /next line asks Phantom to sign in again/);
    assert.match(no(403, "not_owner"), /next line asks Phantom to sign in again/);
    // A refusal from further on keeps the session: no promise of a new sign-in.
    assert.equal(
      no(403, "forbidden"),
      "Only this vault’s owner can talk to the council. Nothing was sent (forbidden).",
    );
    assert.match(no(404), /doesn’t follow this vault/);
    assert.match(no(409, "busy", { busyTurn: "t1" }), /still on your last message/);
    assert.match(no(503, "owner_unavailable"), /couldn’t check who owns the vault/);
    assert.match(no(502, "bad_gateway"), /couldn’t answer just now \(bad_gateway\)/);
  });

  it("says how long to wait after too many lines", () => {
    assert.match(no(429, "too_many", { retryAfterSec: 40 }), /in 40 s\./);
    assert.match(no(429, "too_many", { retryAfterSec: 300 }), /in 5 min\./);
    assert.match(no(429, "too_many"), /in a minute\./);
  });
});

describe("where a line that didn't go through shows", () => {
  const miss = (key: number, after: string | null) => ({ key, after, question: `q${key}`, text: "no" });
  const ids = (rows: ReturnType<typeof chatRows>) => rows.map((r) => (r.turn ? r.turn.id : `m${r.missed.key}`));

  it("goes after the last turn known when it was sent, whatever the clocks say", () => {
    const rows = chatRows([turn("t1"), turn("t2")], [miss(0, null), miss(1, "t1"), miss(2, "t2"), miss(3, "t1")]);
    assert.deepEqual(ids(rows), ["m0", "t1", "m1", "m3", "t2", "m2"]);
  });

  it("goes first when the turn it followed is no longer read", () => {
    assert.deepEqual(ids(chatRows([turn("t2")], [miss(0, "t1")])), ["m0", "t2"]);
  });
});

describe("a line the chat box keeps", () => {
  it("is one over 500 characters, counted as the agent counts them", () => {
    assert.equal(lineProblem("a".repeat(500)), null);
    assert.equal(lineProblem(`  ${"a".repeat(500)}  `), null);
    assert.equal(lineProblem("a".repeat(501)), "The council takes up to 500 characters; this line has 501.");
  });
});
