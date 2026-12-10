import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatTurn } from "./council-chat.ts";
import {
  addressOf,
  askProblemText,
  chatRefreshMs,
  chatRows,
  endedTurns,
  goalChoiceOf,
  goalRows,
  goalToApply,
  lineProblem,
  MOVE_NOW,
  mergeTurns,
  opensMeeting,
  QUICK_QUESTIONS,
  RUNNING_MS,
  requestStates,
  sameGoal,
  TimedOut,
  tierAsk,
  vaultGoalOf,
  withTimeout,
} from "./vault-chat.ts";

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
    assert.match(no(409, "a meeting for V1 is already running"), /in a meeting right now/);
    // The owner's last line from another tab: no turn id, still the owner's line.
    assert.match(no(409, "a line for V1 is being answered"), /still on your last message/);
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
  const miss = (key: number, after: string | null, lost: string | null = null) => ({
    key,
    after,
    question: `q${key}`,
    text: "no",
    turn: lost,
  });
  const ids = (rows: ReturnType<typeof chatRows>) => rows.map((r) => (r.turn ? r.turn.id : `m${r.missed.key}`));

  it("goes after the last turn known when it was sent, whatever the clocks say", () => {
    const rows = chatRows([turn("t1"), turn("t2")], [miss(0, null), miss(1, "t1"), miss(2, "t2"), miss(3, "t1")]);
    assert.deepEqual(ids(rows), ["m0", "t1", "m1", "m3", "t2", "m2"]);
  });

  it("goes away once the turn the screen let go of shows in the chat again", () => {
    // The meeting the owner opened couldn't be read for a while; then the agent answered it.
    assert.deepEqual(ids(chatRows([turn("t1")], [miss(0, null, "t2")])), ["m0", "t1"]);
    assert.deepEqual(ids(chatRows([turn("t1"), turn("t2")], [miss(0, null, "t2")])), ["t1", "t2"]);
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

describe("the quick replies", () => {
  it("start with Move it now, the one that opens a meeting", () => {
    assert.equal(QUICK_QUESTIONS[0], MOVE_NOW);
    assert.equal(MOVE_NOW, "Move it now");
  });
  it("send only those words, typed or tapped, as a move", () => {
    assert.equal(opensMeeting(MOVE_NOW), true);
    assert.equal(opensMeeting("  Move it now "), true);
    assert.equal(opensMeeting("Move it now please"), false);
    assert.equal(opensMeeting("Why this range?"), false);
  });
});

describe("where a raise's signature request stands", () => {
  it("is waiting while pending or held on screen, gone once answered, and unread when not listed", () => {
    const states = requestStates(
      [
        { id: "a", status: "pending" },
        { id: "b", status: "signed" },
        { id: "c", status: "expired" },
        { id: "d", status: "rejected" },
      ],
      ["c"],
    );
    assert.equal(states.get("a"), "waiting");
    assert.equal(states.get("b"), "gone");
    // The owner is signing it: the card stays up though the agent already moved on.
    assert.equal(states.get("c"), "waiting");
    assert.equal(states.get("d"), "gone");
    // Asked a moment ago, not read yet: no word on it, so the chat keeps its link and has the requests read again.
    assert.equal(states.get("e"), undefined);
  });
});

describe("a turn that can change the vault ends", () => {
  it("reads the cards again once, for a move, lower or raise seen running here", () => {
    const move = turn("m", { kind: "move", status: "answered" });
    const lower = turn("l", { kind: "lower", status: "failed" });
    const question = turn("q", { status: "answered" });
    const still = turn("r", { kind: "move", status: "running" });
    const seen = new Set(["m", "l", "q", "r"]);
    assert.deepEqual(endedTurns([move, lower, question, still], seen, new Set()), ["m", "l"]);
    assert.deepEqual(endedTurns([move, lower], seen, new Set(["m"])), ["l"]);
  });
  it("leaves one that had ended before this screen saw it", () => {
    assert.deepEqual(endedTurns([turn("m", { kind: "move", status: "answered" })], new Set(), new Set()), []);
  });
});

describe("who a line is for", () => {
  it("sends @Lumen, @Nyx or @Kit as `to`, with the name taken off the line", () => {
    assert.deepEqual(addressOf("@Nyx why did you object?"), { to: "nyx", text: "why did you object?" });
    assert.deepEqual(addressOf("  @lumen, what moved the price?"), { to: "lumen", text: "what moved the price?" });
    assert.deepEqual(addressOf("@KIT: lower the LP tier to 1"), { to: "kit", text: "lower the LP tier to 1" });
    assert.deepEqual(addressOf("@Nyx"), { to: "nyx", text: "" });
  });
  it("leaves any other line to the council", () => {
    assert.deepEqual(addressOf("Why this range?"), { to: null, text: "Why this range?" });
    assert.deepEqual(addressOf("@Bob why?"), { to: null, text: "@Bob why?" });
    assert.deepEqual(addressOf("Ask @Nyx why"), { to: null, text: "Ask @Nyx why" });
    assert.deepEqual(addressOf("@Nyxx why"), { to: null, text: "@Nyxx why" });
    assert.deepEqual(addressOf("@constructor why"), { to: null, text: "@constructor why" });
    assert.deepEqual(addressOf("@toString"), { to: null, text: "@toString" });
  });
});

describe("the tier sheet's line", () => {
  it("sends a lower with `lower`, so the agent lowers it at once", () => {
    assert.deepEqual(tierAsk("lp", 2, 1), { text: "Lower the LP tier to 1", lower: { job: "lp", tier: 1 } });
    assert.deepEqual(tierAsk("hedge", 3, 0), { text: "Lower the Hedge tier to 0", lower: { job: "hedge", tier: 0 } });
  });
  it("sends a raise as words the agent reads as one (a card for the owner to sign)", () => {
    assert.deepEqual(tierAsk("lst", 1, 3), { text: "Raise the LST tier to 3" });
    assert.deepEqual(tierAsk("rebalance", 0, 1), { text: "Raise the Rebalance tier to 1" });
  });
  it("sends nothing when the tier stays", () => {
    assert.equal(tierAsk("lp", 2, 2), null);
  });
});

describe("a goal the council proposes", () => {
  const careful = { maxBehindHold: -0.01, move: "calm", end: "base" } as const;
  const usual = { maxBehindHold: -0.03, move: "normal", end: "any" } as const;
  it("reads only goals the agent saves", () => {
    assert.deepEqual(goalChoiceOf({ ...careful, setAt: "x", source: "owner" }), careful);
    assert.equal(goalChoiceOf({ ...careful, maxBehindHold: -0.02 }), null);
    assert.equal(goalChoiceOf({ ...careful, move: "fast" }), null);
    assert.equal(goalChoiceOf(null), null);
  });
  it("shows each pick before and after", () => {
    assert.deepEqual(goalRows(careful, usual, "JUP"), [
      { label: "Limit", now: "−3% vs. just holding", next: "−1% vs. just holding" },
      { label: "Pace", now: "Normal: move when it pays", next: "Calm: fewer, wider moves" },
      { label: "End with", now: "Don’t mind", next: "Stack JUP" },
    ]);
  });
  it("knows a goal already in use", () => {
    assert.equal(sameGoal(careful, { ...careful }), true);
    assert.equal(sameGoal(careful, usual), false);
  });
});

describe("the goal a card applies", () => {
  const CAREFUL_FROM_5 = { maxBehindHold: -0.03, move: "calm", end: "any" } as const;
  it("reads the owner's goal from chosen in the vault read, the default when there is none", () => {
    const read = {
      maxBehindHold: -0.01,
      vsHold: 0.002,
      source: "owner",
      chosen: { maxBehindHold: -0.01, move: "calm", end: "base", setAt: "2026-12-10T09:00:00Z" },
    };
    assert.deepEqual(vaultGoalOf(read), { maxBehindHold: -0.01, move: "calm", end: "base" });
    assert.deepEqual(vaultGoalOf({ maxBehindHold: -0.03, vsHold: null, source: "default", chosen: null }), {
      maxBehindHold: -0.03,
      move: "normal",
      end: "any",
    });
    assert.equal(vaultGoalOf(undefined), null);
  });
  it("puts a card's own change on top of the goal now", () => {
    const now = { maxBehindHold: -0.05, move: "normal", end: "any" } as const;
    assert.deepEqual(goalToApply(CAREFUL_FROM_5, now, now), CAREFUL_FROM_5);
  });
  it("never lets an older card loosen a goal tightened after it", () => {
    // Proposed at −5% ("Stack JUP"); a careful card then took the vault to −3% and calm.
    const stack = { maxBehindHold: -0.05, move: "normal", end: "base" } as const;
    const from = { maxBehindHold: -0.05, move: "normal", end: "any" } as const;
    const now = { maxBehindHold: -0.03, move: "calm", end: "any" } as const;
    assert.deepEqual(goalToApply(stack, from, now), { maxBehindHold: -0.03, move: "calm", end: "base" });
    // An older careful card (−5% → −3%) after the owner went to −1%: stays at −1%.
    const tight = { maxBehindHold: -0.01, move: "calm", end: "base" } as const;
    assert.deepEqual(goalToApply(CAREFUL_FROM_5, from, tight), tight);
  });
});

describe("a wait that ends", () => {
  it("passes on the answer that comes in time", async () => {
    assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
    await assert.rejects(withTimeout(Promise.reject(new Error("closed")), 50), /closed/);
  });
  it("gives up with TimedOut when no answer comes", async () => {
    await assert.rejects(withTimeout(new Promise(() => {}), 10), TimedOut);
  });
});
