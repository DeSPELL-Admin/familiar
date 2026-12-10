import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import bs58 from "bs58";
import { askCouncil, type ChatTurn, chatTurnOf, chatTurns, MAX_LINE, waitForTurn } from "./council-chat.ts";
import { SESSION_HEADER } from "./owner-message.ts";
import type { SessionStore } from "./owner-session.ts";

const VAULT = "Vau1t11111111111111111111111111111111111111";
const NOW = Date.parse("2026-12-10T06:00:00.000Z");

function memory(): SessionStore {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

function owner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const w = {
    address: bs58.encode(publicKey.export({ format: "der", type: "spki" }).subarray(12)),
    prompts: 0,
    signMessage: async (message: Uint8Array) => {
      w.prompts += 1;
      return new Uint8Array(sign(null, message, privateKey));
    },
  };
  return w;
}

const turn = (over: Partial<ChatTurn> = {}): Record<string, unknown> => ({
  id: "chat_1",
  vault: VAULT,
  askedAt: "2026-12-10T06:00:00.000Z",
  question: "Why this range?",
  agent: "kit",
  status: "answered",
  answer: "Because the price sat there.",
  cites: ["Range: time in range, 30 d"],
  meetingId: "m-3",
  model: "claude-sonnet-5-5",
  ...over,
});

/** A stand-in agent proxy answering each POST in turn, recording what it was sent. */
function proxy(answers: Array<{ status: number; body: unknown }>) {
  const sent: Array<{ url: string; session: string | null; body: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      session: new Headers(init.headers).get(SESSION_HEADER),
      body: JSON.parse(String(init.body)),
    });
    const a = answers.shift() ?? { status: 500, body: {} };
    return Response.json(a.body, { status: a.status });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

describe("askCouncil", () => {
  it("signs a session for the first line only, and sends the trimmed line with it", async () => {
    const w = owner();
    const store = memory();
    const p = proxy([
      { status: 200, body: turn() },
      { status: 200, body: turn({ id: "chat_2" }) },
    ]);
    const o = {
      vault: VAULT,
      owner: w.address,
      signMessage: w.signMessage,
      site: "web.test",
      fetchImpl: p.fetchImpl,
      now: () => NOW,
      store,
    };
    const first = await askCouncil({ ...o, body: { text: "  Why this range?  ", to: "lumen" } });
    assert.ok(first.ok);
    assert.equal(first.turn.kind, "question"); // the first deployed agent sends no kind
    assert.equal(first.turn.to, null);
    assert.equal(p.sent[0]?.url, `/api/agent/vaults/${VAULT}/ask`);
    assert.deepEqual(p.sent[0]?.body, { text: "Why this range?", to: "lumen" });
    assert.ok(p.sent[0]?.session);
    const second = await askCouncil({ ...o, body: { text: "And the hedge?" } });
    assert.ok(second.ok);
    assert.equal(w.prompts, 1);
    assert.equal(p.sent[1]?.session, p.sent[0]?.session);
  });

  it("a kept session the server refuses is signed again once; a fresh one refused is not retried", async () => {
    const w = owner();
    const store = memory();
    const p = proxy([
      { status: 200, body: turn() },
      { status: 401, body: { error: "sign_in" } },
      { status: 200, body: turn({ id: "chat_3" }) },
      { status: 403, body: { error: "not_owner" } },
      { status: 403, body: { error: "not_owner" } },
    ]);
    const o = {
      vault: VAULT,
      owner: w.address,
      signMessage: w.signMessage,
      site: "web.test",
      fetchImpl: p.fetchImpl,
      now: () => NOW,
      store,
    };
    await askCouncil({ ...o, body: { text: "one" } });
    const again = await askCouncil({ ...o, body: { text: "two" } });
    assert.ok(again.ok);
    assert.equal(w.prompts, 2);
    // The refused session was forgotten and a new one signed (the same bytes here: same second, Ed25519 is fixed).
    assert.equal(p.sent.length, 3);
    // Kept session refused, signed again, refused again: stop and forget it.
    const refused = await askCouncil({ ...o, body: { text: "three" } });
    assert.deepEqual(refused, { ok: false, status: 403, error: "not_owner" });
    assert.equal(w.prompts, 3);
    assert.equal(p.sent.length, 5);
  });

  it("keeps the session on a 401/403 that is not the web server's refusal, and on 503 owner_unavailable", async () => {
    const w = owner();
    const store = memory();
    const p = proxy([
      { status: 200, body: turn() },
      { status: 401, body: { error: "unauthorized" } }, // the agent's own 401 (its admin token), passed on
      { status: 403, body: { error: "forbidden" } }, // a proxy in front, not ours
      { status: 503, body: { error: "owner_unavailable" } },
      { status: 200, body: turn({ id: "chat_4" }) },
    ]);
    const o = {
      vault: VAULT,
      owner: w.address,
      signMessage: w.signMessage,
      site: "web.test",
      fetchImpl: p.fetchImpl,
      now: () => NOW,
      store,
    };
    await askCouncil({ ...o, body: { text: "one" } });
    assert.deepEqual(await askCouncil({ ...o, body: { text: "two" } }), {
      ok: false,
      status: 401,
      error: "unauthorized",
    });
    assert.deepEqual(await askCouncil({ ...o, body: { text: "three" } }), {
      ok: false,
      status: 403,
      error: "forbidden",
    });
    assert.deepEqual(await askCouncil({ ...o, body: { text: "four" } }), {
      ok: false,
      status: 503,
      error: "owner_unavailable",
    });
    assert.ok((await askCouncil({ ...o, body: { text: "five" } })).ok);
    // One signature for all five, sent once each: nothing was forgotten or retried.
    assert.equal(w.prompts, 1);
    assert.equal(p.sent.length, 5);
    assert.ok(p.sent.every((x) => x.session === p.sent[0]?.session));
  });

  it("passes on busy and too-many with what to do next", async () => {
    const w = owner();
    const p = proxy([
      { status: 409, body: { error: "busy", turn: "chat_9" } },
      { status: 429, body: { error: "slow down", retryAfterSec: 40 } },
      { status: 202, body: turn({ kind: "move", status: "running", answer: "" }) },
    ]);
    const o = {
      vault: VAULT,
      owner: w.address,
      signMessage: w.signMessage,
      site: "web.test",
      fetchImpl: p.fetchImpl,
      now: () => NOW,
      store: memory(),
    };
    assert.deepEqual(await askCouncil({ ...o, body: { text: "hi" } }), {
      ok: false,
      status: 409,
      error: "busy",
      busyTurn: "chat_9",
    });
    assert.deepEqual(await askCouncil({ ...o, body: { text: "hi" } }), {
      ok: false,
      status: 429,
      error: "slow down",
      retryAfterSec: 40,
    });
    const moving = await askCouncil({ ...o, body: { text: "Move it now", move: true } });
    assert.ok(moving.ok && moving.turn.status === "running" && moving.turn.kind === "move");
  });

  it("sends nothing for an empty or too long line, or when the owner does not sign", async () => {
    const w = owner();
    const p = proxy([]);
    const o = {
      vault: VAULT,
      owner: w.address,
      site: "web.test",
      fetchImpl: p.fetchImpl,
      now: () => NOW,
      store: memory(),
    };
    assert.equal((await askCouncil({ ...o, signMessage: w.signMessage, body: { text: "   " } })).ok, false);
    const long = await askCouncil({ ...o, signMessage: w.signMessage, body: { text: "가".repeat(MAX_LINE + 1) } });
    assert.ok(!long.ok && long.status === 400);
    // 500 code points of a character outside the BMP is still one line (the agent counts code points).
    const emoji = proxy([{ status: 200, body: turn() }]);
    const fits = await askCouncil({
      ...o,
      signMessage: w.signMessage,
      fetchImpl: emoji.fetchImpl,
      body: { text: "🦊".repeat(MAX_LINE) },
    });
    assert.ok(fits.ok);
    const no = await askCouncil({
      ...o,
      signMessage: async () => Promise.reject(new Error("rejected")),
      store: memory(),
      body: { text: "hi" },
    });
    assert.deepEqual(no, { ok: false, status: 0, error: "not_signed" });
    assert.equal(p.sent.length, 0);
  });
});

describe("reading the chat", () => {
  it("reads turns, leaving out anything that is not one", async () => {
    const fetchImpl = (async () =>
      Response.json([
        turn(),
        { id: "x" },
        turn({ id: "chat_2", kind: "lower", to: "nyx" }),
      ])) as unknown as typeof fetch;
    const turns = await chatTurns(VAULT, fetchImpl);
    assert.deepEqual(
      turns?.map((t) => [t.id, t.kind, t.to]),
      [
        ["chat_1", "question", null],
        ["chat_2", "lower", "nyx"],
      ],
    );
    assert.equal(chatTurnOf(turn({ kind: "sell" as never })), null);
    assert.equal(chatTurnOf(turn({ agent: "bob" as never })), null);
  });

  it("waits on a running turn until it finishes, and stops when the page goes", async () => {
    const reads = [turn({ status: "running", answer: "" }), turn({ status: "running", answer: "" }), turn()];
    const fetchImpl = (async () => Response.json(reads.shift())) as unknown as typeof fetch;
    const seen: string[] = [];
    const done = await waitForTurn(VAULT, "chat_1", {
      fetchImpl,
      sleep: async () => {},
      onUpdate: (t) => seen.push(t.status),
    });
    assert.equal(done?.status, "answered");
    assert.deepEqual(seen, ["running", "running", "answered"]);

    const stop = new AbortController();
    const running = (async () => {
      stop.abort();
      return Response.json(turn({ status: "running", answer: "" }));
    }) as unknown as typeof fetch;
    assert.equal(
      await waitForTurn(VAULT, "chat_1", { fetchImpl: running, signal: stop.signal, sleep: async () => {} }),
      null,
    );

    const gone = (async () => Response.json({ error: "not_found" }, { status: 404 })) as unknown as typeof fetch;
    assert.equal(await waitForTurn(VAULT, "chat_1", { fetchImpl: gone, sleep: async () => {} }), null);
  });
});
