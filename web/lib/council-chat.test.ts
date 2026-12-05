import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHAT_SESSION_HEADER,
  chatBody,
  chatSessionHeader,
  isJsonType,
  readChatAnswer,
  readChatTurn,
  sendChat,
} from "./council-chat.ts";
import { OWNER_SESSION_HEADER } from "./owner-session.ts";

const ID = "chat_0b5e5a0e-4a8c-4b7e-9d0c-1f2e3d4c5b6a";
const turn = (more: Record<string, unknown>) => ({
  id: ID,
  chain: "unichain-sepolia",
  vault: "0x000000000000000000000000000000000000fA01",
  kind: "question",
  status: "done",
  startedAt: "2026-12-04T00:00:00Z",
  finishedAt: "2026-12-04T00:00:02Z",
  reply: { agent: "kit", text: "We moved because the price left the range." },
  tier: null,
  raise: null,
  meeting: null,
  error: null,
  ...more,
});

test("readChatTurn keeps the fields the screen reads and refuses other bodies", () => {
  const t = readChatTurn(turn({ kind: "lower-tier", tier: { from: 3, to: 1 } }));
  assert.deepEqual(t?.tier, { from: 3, to: 1 });
  assert.equal(t?.reply, "We moved because the price left the range.");
  assert.equal(readChatTurn(turn({ id: "chat_../../x" })), null);
  assert.equal(readChatTurn(turn({ kind: "dance" })), null);
  assert.equal(readChatTurn(turn({ tier: { from: 3, to: 9 } }))?.tier, null);
  assert.equal(readChatTurn({ error: "council_off" }), null);
});

test("readChatTurn and readChatAnswer keep who answered: the named agent, Kit when the reply names none", () => {
  const nyx = readChatAnswer(200, turn({ to: "nyx", reply: { agent: "nyx", text: "The swap was too big." } }));
  assert.deepEqual(nyx, { kind: "said", agent: "nyx", text: "The swap was too big.", raise: null });
  assert.equal(readChatTurn(turn({ reply: { agent: "someone", text: "hi" } }))?.replyAgent, "kit");
  assert.equal(readChatTurn(turn({ reply: null }))?.replyAgent, "kit");
});

test("a goal turn carries its proposal to the card; a malformed goal shows no card", () => {
  const proposal = { lossLimit: 0.01, pace: "calm", endToken: "any" };
  const previous = { lossLimit: 0.03, pace: "calm", endToken: "any" };
  const out = readChatAnswer(
    200,
    turn({ kind: "goal", goal: { proposal, previous }, reply: { agent: "kit", text: "Here." } }),
  );
  assert.deepEqual(out, { kind: "said", agent: "kit", text: "Here.", raise: null, goal: { proposal, previous } });
  const first = readChatTurn(turn({ kind: "goal", goal: { proposal, previous: null } }));
  assert.deepEqual(first?.goal, { proposal, previous: null });
  for (const goal of [
    { proposal: { ...proposal, lossLimit: 0.5 }, previous: null },
    { proposal, previous: "x" },
    null,
  ]) {
    const said = readChatAnswer(200, turn({ kind: "goal", goal }));
    assert.equal(said.kind === "said" && said.goal, undefined);
  }
});

test("readChatAnswer: a turn, a running turn, a refusal Kit explains, or off", () => {
  assert.deepEqual(readChatAnswer(200, turn({})), {
    kind: "said",
    agent: "kit",
    text: "We moved because the price left the range.",
    raise: null,
  });
  assert.deepEqual(readChatAnswer(202, turn({ kind: "action", status: "running", reply: null })), {
    kind: "running",
    id: ID,
  });
  const raise = readChatAnswer(200, turn({ kind: "raise-tier", raise: { from: 1, to: 2 } }));
  assert.equal(raise.kind === "said" && raise.raise?.to, 2);
  const failed = readChatAnswer(200, turn({ status: "failed", reply: null, error: "the scorer is off" }));
  assert.equal(failed.kind === "said" && failed.text, "That didn’t go through: the scorer is off.");
  const lowered = readChatAnswer(200, turn({ kind: "lower-tier", reply: null, tier: { from: 2, to: 0 } }));
  assert.equal(lowered.kind === "said" && lowered.text, "Done. Tier 2 → 0.");
  assert.match(String((readChatAnswer(409, { error: "busy", turn: ID }) as { text: string }).text), /still on/);
  assert.match(String((readChatAnswer(429, { error: "too many" }) as { text: string }).text), /busy/);
  assert.match(String((readChatAnswer(400, { error: "text must be…" }) as { text: string }).text), /couldn’t take/);
  assert.deepEqual(readChatAnswer(503, { error: "council_off", reason: "COUNCIL_MODEL is not set" }), {
    kind: "off",
    reason: "COUNCIL_MODEL is not set",
  });
  assert.equal(readChatAnswer(404, { error: "not watched" }).kind, "off");
  assert.equal(readChatAnswer(409, { error: "the council is off on hedera-testnet" }).kind, "off");
  assert.equal(readChatAnswer(502, null).kind, "off");
});

test("sendChat asks again by id while the turn runs", async () => {
  const calls: string[] = [];
  const answers: [number, unknown][] = [
    [202, turn({ kind: "action", status: "running", reply: null })],
    [502, { error: "server_unreachable" }],
    [200, turn({ kind: "action", status: "running", reply: null })],
    [200, turn({ kind: "action", reply: { agent: "kit", text: "Moved." }, meeting: { id: "m1", hcsRef: null } })],
  ];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  let running = 0;
  const out = await sendChat(
    { chain: "unichain-sepolia", vault: "0x1", text: "move now" },
    { fetchImpl, sleep: async () => {}, onRunning: () => running++ },
  );
  assert.deepEqual(out, { kind: "said", agent: "kit", text: "Moved.", raise: null });
  assert.equal(running, 1);
  assert.deepEqual(calls, ["/api/chat", `/api/chat/${ID}`, `/api/chat/${ID}`, `/api/chat/${ID}`]);
});

test("sendChat is off when the server cannot be reached, and gives up on a turn it lost", async () => {
  const down = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  assert.equal(
    (await sendChat({ chain: "unichain-sepolia", vault: "0x1", lowerTo: 1 }, { fetchImpl: down })).kind,
    "off",
  );
  const answers: [number, unknown][] = [
    [202, turn({ status: "running", reply: null })],
    [404, { error: "no chat turn" }],
  ];
  const lost = (async () => {
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const out = await sendChat(
    { chain: "unichain-sepolia", vault: "0x1", text: "hi" },
    { fetchImpl: lost, sleep: async () => {} },
  );
  assert.equal(out.kind === "said" && /lost track/.test(out.text), true);
});

test("chatBody passes on only the checked fields", () => {
  const vault = "0x000000000000000000000000000000000000fA01";
  assert.deepEqual(chatBody({ chain: "unichain-sepolia", vault, text: "  why?  ", extra: 1 }), {
    chain: "unichain-sepolia",
    vault,
    text: "why?",
  });
  assert.deepEqual(chatBody({ chain: "hedera-testnet", vault, lowerTo: 0 }), {
    chain: "hedera-testnet",
    vault,
    lowerTo: 0,
  });
  assert.equal(chatBody({ chain: "mainnet", vault, text: "hi" }), null);
  // The group chat's "@": a known agent goes on with the line; anything else is not a body.
  assert.deepEqual(chatBody({ chain: "hedera-testnet", vault, text: "why?", to: "nyx" }), {
    chain: "hedera-testnet",
    vault,
    text: "why?",
    to: "nyx",
  });
  assert.deepEqual(chatBody({ chain: "hedera-testnet", vault, text: "why?", to: null }), {
    chain: "hedera-testnet",
    vault,
    text: "why?",
  });
  assert.equal(chatBody({ chain: "hedera-testnet", vault, text: "why?", to: "Nyx" }), null);
  assert.equal(chatBody({ chain: "hedera-testnet", vault, text: "why?", to: "owner" }), null);
  assert.equal(chatBody({ chain: "hedera-testnet", vault, lowerTo: 1, to: "kit" }), null);
  assert.equal(chatBody({ chain: "unichain-sepolia", vault: "0x1", text: "hi" }), null);
  assert.equal(chatBody({ chain: "unichain-sepolia", vault, text: "hi", lowerTo: 1 }), null);
  assert.equal(chatBody({ chain: "unichain-sepolia", vault, lowerTo: 4 }), null);
  assert.equal(chatBody({ chain: "unichain-sepolia", vault, text: "x".repeat(501) }), null);
  assert.equal(chatBody({ chain: "unichain-sepolia", vault, text: "   " }), null);
});

test("isJsonType takes only a JSON media type, as the server does", () => {
  assert.equal(isJsonType("application/json"), true);
  assert.equal(isJsonType("Application/JSON; charset=utf-8"), true);
  assert.equal(isJsonType("text/plain"), false);
  assert.equal(isJsonType("application/x-www-form-urlencoded"), false);
  assert.equal(isJsonType(null), false);
});

test("sendChat stops asking once the screen has gone", async () => {
  const stop = new AbortController();
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify(turn({ kind: "action", status: "running", reply: null })), { status: 202 });
  }) as unknown as typeof fetch;
  const out = await sendChat(
    { chain: "unichain-sepolia", vault: "0x1", text: "move now" },
    { fetchImpl, sleep: async () => stop.abort(), signal: stop.signal },
  );
  assert.equal(out.kind, "off");
  assert.equal(calls, 1);
});

test("sendChat sends the owner's session on the line, not on the reads by id", async () => {
  assert.equal(CHAT_SESSION_HEADER, OWNER_SESSION_HEADER);
  const seen: [string, string | null][] = [];
  const answers: [number, unknown][] = [
    [202, turn({ kind: "action", status: "running", reply: null })],
    [200, turn({ kind: "action", reply: { agent: "kit", text: "Held." } })],
  ];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push([url, new Headers(init?.headers).get(CHAT_SESSION_HEADER)]);
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const out = await sendChat(
    { chain: "hedera-testnet", vault: "0x1", text: "Move now." },
    { fetchImpl, sleep: async () => {}, session: "eyJvd25lciI6IjB4In0" },
  );
  assert.deepEqual(out, { kind: "said", agent: "kit", text: "Held.", raise: null });
  assert.deepEqual(seen, [
    ["/api/chat", "eyJvd25lciI6IjB4In0"],
    [`/api/chat/${ID}`, null],
  ]);
});

test("sendChat tells the screen when the server refuses the owner's session, and only then", async () => {
  const send = async (status: number, body: unknown) => {
    let refused = 0;
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const out = await sendChat(
      { chain: "unichain-sepolia", vault: "0x1", text: "why this range?" },
      { fetchImpl, sleep: async () => {}, session: "eyJvd25lciI6IjB4In0", onSessionRefused: () => refused++ },
    );
    return { out, refused };
  };
  for (const status of [401, 403]) {
    const { out, refused } = await send(status, { error: "the owner session has expired" });
    assert.equal(refused, 1, `${status}`);
    assert.equal(out.kind, "said");
    assert.match(
      String((out as { text: string }).text),
      /Nothing was sent: the owner session has expired\. The next try asks MetaMask/,
    );
  }
  for (const [status, body] of [
    [200, turn({ reply: { agent: "kit", text: "Because." } })],
    [429, { error: "busy" }],
    [503, { error: "council_off" }],
    [400, { error: "too long" }],
    [404, { error: "vault_not_watched" }],
    [409, { error: "chat_off", turn: null }],
    [502, { error: "server_unreachable" }],
  ] as const) {
    assert.equal((await send(status, body)).refused, 0, `${status}`);
  }
  // The screen left while the line was out: the refusal still counts, and nothing is said.
  const stop = new AbortController();
  let refused = 0;
  const out = await sendChat(
    { chain: "unichain-sepolia", vault: "0x1", text: "why this range?" },
    {
      fetchImpl: (async () => {
        stop.abort();
        return new Response(JSON.stringify({ error: "the owner session has expired" }), { status: 403 });
      }) as unknown as typeof fetch,
      signal: stop.signal,
      onSessionRefused: () => refused++,
    },
  );
  assert.equal(refused, 1);
  assert.equal(out.kind, "off");
});

test("readChatAnswer: a refused owner session is said, never off (the screen must not lower by itself)", () => {
  const missing = readChatAnswer(401, {
    error: "sign in as the vault's owner: the x-familiar-session header is missing",
  });
  assert.equal(missing.kind, "said");
  assert.match(String((missing as { text: string }).text), /Only this vault’s owner.*header is missing/);
  const other = readChatAnswer(403, { error: "the session is for the vault 0xabc on unichain-sepolia, not this one" });
  assert.equal(other.kind, "said");
  assert.match(String((other as { text: string }).text), /Nothing was sent: the session is for the vault/);
});

test("chatSessionHeader passes on one base64url value only", () => {
  assert.equal(chatSessionHeader("eyJvd25lciI6IjB4In0"), "eyJvd25lciI6IjB4In0");
  for (const bad of [null, "", "a b", "abc=", "abc\r\nx-other: 1", "x".repeat(2049)]) {
    assert.equal(chatSessionHeader(bad), null, String(bad).slice(0, 20));
  }
});
