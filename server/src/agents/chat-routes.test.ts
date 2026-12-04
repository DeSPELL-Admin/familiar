import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Hex } from "@familiar/shared";
import { createHttpServer } from "../http.ts";
import type { ChatView } from "./chat-routes.ts";
import { type ChatInput, ChatRefused, type ChatTurn } from "./chat-turns.ts";

const VAULT: Hex = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ID = "chat_00000000-0000-4000-8000-000000000001";

const turn = (over: Partial<ChatTurn>): ChatTurn => ({
  id: ID,
  chain: "unichain-sepolia",
  vault: VAULT,
  kind: "question",
  status: "done",
  startedAt: "2026-12-04T00:00:00.000Z",
  finishedAt: "2026-12-04T00:00:01.000Z",
  reply: { agent: "kit", text: "No meeting has run for this vault yet." },
  tier: null,
  raise: null,
  meeting: null,
  error: null,
  ...over,
});

const sent: ChatInput[] = [];
const view: ChatView = {
  async send(input) {
    sent.push(input);
    if ("text" in input && input.text === "busy")
      throw new ChatRefused(409, "this vault's last chat is still being answered", ID);
    if ("text" in input && input.text === "boom") throw new Error("down at https://rpc.example/v2/key\nmore");
    if ("text" in input && input.text === "Move now.")
      return turn({ kind: "action", status: "running", reply: null, finishedAt: null });
    if ("lowerTo" in input) return turn({ kind: "lower-tier", tier: { from: 3, to: input.lowerTo } });
    return turn({});
  },
  turn: (id) => (id === ID ? turn({}) : null),
};

const on = createHttpServer({ chat: view });
const off = createHttpServer({ chatOff: "COUNCIL_MODEL is not set (claude or scripted)" });
let onUrl = "";
let offUrl = "";

before(async () => {
  for (const server of [on, off]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onUrl = `http://127.0.0.1:${(on.address() as AddressInfo).port}`;
  offUrl = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
});

after(async () => {
  for (const server of [on, off]) await new Promise<void>((resolve) => server.close(() => resolve()));
});

const post = (url: string, body: unknown) =>
  fetch(`${url}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("POST /chat: a finished turn is 200, a running one 202; the line is trimmed and the vault checksummed", async () => {
  sent.length = 0;
  const done = await post(onUrl, {
    chain: "unichain-sepolia",
    vault: VAULT.toLowerCase(),
    text: "  Why this range?  ",
  });
  assert.equal(done.status, 200);
  assert.equal(((await done.json()) as ChatTurn).reply?.text, "No meeting has run for this vault yet.");
  const running = await post(onUrl, { chain: "unichain-sepolia", vault: VAULT, text: "Move now." });
  assert.equal(running.status, 202);
  assert.deepEqual(
    [(await running.json()) as ChatTurn].map((t) => [t.kind, t.status]),
    [["action", "running"]],
  );
  const lower = await post(onUrl, { chain: "hedera-testnet", vault: VAULT, lowerTo: 0 });
  assert.equal(lower.status, 200);
  assert.deepEqual(((await lower.json()) as ChatTurn).tier, { from: 3, to: 0 });
  assert.deepEqual(sent, [
    { chain: "unichain-sepolia", vault: VAULT, text: "Why this range?" },
    { chain: "unichain-sepolia", vault: VAULT, text: "Move now." },
    { chain: "hedera-testnet", vault: VAULT, lowerTo: 0 },
  ]);
});

test("POST /chat: a body that is not one chat line or one lower is 400 and reaches nothing", async () => {
  sent.length = 0;
  const base = { chain: "unichain-sepolia", vault: VAULT };
  const bad: [unknown, RegExp][] = [
    ["not json", /not JSON/],
    [[1], /not an object/],
    [{ ...base, chain: "mainnet", text: "hi" }, /chain must be one of/],
    [{ ...base, vault: "0x12", text: "hi" }, /vault is not an address/],
    [base, /send text or lowerTo/],
    [{ ...base, text: "hi", lowerTo: 1 }, /send text or lowerTo/],
    [{ ...base, text: "   " }, /1 to 500 characters/],
    [{ ...base, text: "x".repeat(501) }, /1 to 500 characters/],
    [{ ...base, text: 42 }, /1 to 500 characters/],
    [{ ...base, lowerTo: 4 }, /lowerTo must be a tier/],
    [{ ...base, lowerTo: "1" }, /lowerTo must be a tier/],
  ];
  for (const [body, error] of bad) {
    const res = await post(onUrl, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(((await res.json()) as { error: string }).error, error);
  }
  const big = await post(onUrl, { ...base, text: "x".repeat(5000) });
  assert.equal(big.status, 413);
  // A cross-site form or no-cors fetch can only send these types; a JSON body under them is still refused.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
    const res = await fetch(`${onUrl}/chat`, {
      method: "POST",
      ...(type ? { headers: { "content-type": type } } : {}),
      body: new Blob([JSON.stringify({ ...base, text: "Lower my tier to 0." })]),
    });
    assert.equal(res.status, 415, String(type));
    assert.match(((await res.json()) as { error: string }).error, /application\/json/);
  }
  const typed = await fetch(`${onUrl}/chat`, {
    method: "POST",
    headers: { "content-type": "Application/JSON; charset=utf-8" },
    body: JSON.stringify({ ...base, text: "Why?" }),
  });
  assert.equal(typed.status, 200, "the type's case and parameters do not matter");
  assert.deepEqual(sent, [{ ...base, text: "Why?" }]);
});

test("POST /chat: a refusal keeps its status and names the running turn; another error is 502 with URLs cut", async () => {
  const busy = await post(onUrl, { chain: "unichain-sepolia", vault: VAULT, text: "busy" });
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { error: "this vault's last chat is still being answered", turn: ID });
  const boom = await post(onUrl, { chain: "unichain-sepolia", vault: VAULT, text: "boom" });
  assert.equal(boom.status, 502);
  assert.deepEqual(await boom.json(), { error: "down at https://rpc.example/…" });
});

test("GET /chat/:id reads a turn; an unknown or malformed id is 404; other methods and paths are not chat's", async () => {
  const known = await fetch(`${onUrl}/chat/${ID}`);
  assert.equal(known.status, 200);
  assert.equal(((await known.json()) as ChatTurn).id, ID);
  for (const id of ["chat_00000000-0000-4000-8000-000000000002", "sig_1", "..%2Fscorer"]) {
    assert.equal((await fetch(`${onUrl}/chat/${id}`)).status, 404, id);
  }
  assert.equal((await fetch(`${onUrl}/chat`)).status, 404, "GET /chat lists nothing");
  assert.equal((await fetch(`${onUrl}/chat/${ID}`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${onUrl}/chat/${ID}/more`)).status, 404);
});

test("chat routes answer 503 with the reason when the council is off", async () => {
  const res = await post(offUrl, { chain: "unichain-sepolia", vault: VAULT, text: "Why?" });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "council_off", reason: "COUNCIL_MODEL is not set (claude or scripted)" });
  assert.equal((await fetch(`${offUrl}/chat/${ID}`)).status, 503);
});
