import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { DEMO_VAULT, demoSignals } from "./fake.ts";
import { createHttpServer } from "./http.ts";
import { setup } from "./test-helpers.ts";
import type { ChatTurn, MeetingRecord, MeetingSummary, SignatureRequest, VaultView } from "./types.ts";

const TOKEN = "test-admin-token";

describe("http api", () => {
  const t = setup();
  const server = createHttpServer({ agent: t.agent, adminToken: TOKEN });
  let base = "";
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const get = async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const post = async (path: string, body: unknown, token: string | null = TOKEN) => {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };

  it("serves the vault list and the vault with per-job tiers", async () => {
    const list = await get("/vaults");
    assert.equal(list.status, 200);
    assert.deepEqual(
      (list.body as { id: string }[]).map((v) => v.id),
      [DEMO_VAULT],
    );
    const vault = (await get(`/vaults/${DEMO_VAULT}`)).body as VaultView;
    assert.equal(vault.tiers.lp.tier, 2);
    assert.equal(vault.tiers.lp.cap, 2);
    assert.equal(vault.reference.stale, false);
    assert.equal(vault.reference.label, "CoinGecko ref · 12s ago");
    assert.equal(vault.reference.provider, "demo");
  });

  it("still serves the vault when CoinGecko is down, with its last price or a chip that says so", async () => {
    const fresh = setup();
    fresh.data.reference = async () => {
      throw new Error("CoinGecko 429");
    };
    const none = await fresh.agent.vaultView(DEMO_VAULT);
    assert.equal(none.reference.price, null);
    assert.equal(none.reference.stale, true);
    assert.equal(none.reference.label, "CoinGecko ref · could not read");

    // This agent's page read a price in the first test: an outage now shows that one, aged on the chip.
    const before = ((await get(`/vaults/${DEMO_VAULT}`)).body as VaultView).reference;
    const reference = t.data.reference;
    t.data.reference = async () => {
      throw new Error("CoinGecko 429");
    };
    try {
      const res = await get(`/vaults/${DEMO_VAULT}`);
      assert.equal(res.status, 200);
      const view = res.body as VaultView;
      assert.equal(view.reference.price, before.price);
      assert.equal(view.reference.at, before.at);
    } finally {
      t.data.reference = reference;
    }
  });

  it("refuses writes without the token", async () => {
    assert.equal((await post(`/vaults/${DEMO_VAULT}/meetings`, {}, null)).status, 401);
    assert.equal((await post(`/vaults/${DEMO_VAULT}/meetings`, {}, "wrong-token-xxxx")).status, 401);
  });

  it("runs a meeting and lists it", async () => {
    const run = await post(`/vaults/${DEMO_VAULT}/meetings`, { reason: "owner", detail: "test" });
    assert.equal(run.status, 200);
    const meeting = run.body as MeetingRecord;
    const list = (await get(`/vaults/${DEMO_VAULT}/meetings`)).body as MeetingSummary[];
    assert.equal(list[0]?.id, meeting.id);
    assert.equal((await get(`/vaults/${DEMO_VAULT}/meetings/${meeting.id}`)).status, 200);
    assert.equal((await get(`/vaults/${DEMO_VAULT}/meetings/nope`)).status, 404);
    const record = (await get(`/vaults/${DEMO_VAULT}/record`)).body as { memos: unknown[] };
    assert.equal(record.memos.length, 1);
    // A goal wake can be asked for too (a rehearsal of the goal watch's meeting).
    const goal = await post(`/vaults/${DEMO_VAULT}/meetings`, { reason: "goal", detail: "test" });
    assert.equal(goal.status, 200);
    assert.equal((goal.body as MeetingRecord).wake.reason, "goal");
  });

  it("serves tiers, signals and signature requests, and takes the owner's answer", async () => {
    const tiers = (await get(`/vaults/${DEMO_VAULT}/tiers`)).body as { limits: Record<string, number[]> };
    assert.deepEqual(tiers.limits.lp, [0, 0.1, 0.25, 0.5]);
    const signals = (await get(`/vaults/${DEMO_VAULT}/signals`)).body as { risk: boolean; wakeOn: string };
    assert.equal(signals.risk, true);
    assert.equal(signals.wakeOn, "open interest +24% in 1h");
    t.data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    const quiet = (await get(`/vaults/${DEMO_VAULT}/signals`)).body as {
      risk: boolean;
      wakeOn: null;
      fundingVs7d: null;
    };
    assert.deepEqual([quiet.risk, quiet.wakeOn, quiet.fundingVs7d], [false, null, null]);

    // LP Tier 1 allows 10% of the vault; this move needs a bigger swap, so the owner is asked.
    t.vault().tiers.lp.tier = 1;
    for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    t.clock.advance(30);
    await post(`/vaults/${DEMO_VAULT}/meetings`, {});
    const pending = (await get(`/vaults/${DEMO_VAULT}/signatures`)).body as SignatureRequest[];
    const request = pending.find((s) => s.status === "pending");
    assert.ok(request);
    assert.equal((await get(`/signatures/${request.id}`)).status, 200);
    // The sign screen asks for a fresh owner transaction when it opens.
    const fresh = await post(`/signatures/${request.id}/tx`, {});
    assert.equal(fresh.status, 200);
    assert.ok((fresh.body as SignatureRequest).transaction);
    assert.equal((await post("/signatures/nope/tx", {})).status, 404);
    const rejected = await post(`/signatures/${request.id}`, { status: "rejected" });
    assert.equal((rejected.body as SignatureRequest).status, "rejected");
    assert.equal((await post(`/signatures/${request.id}`, { status: "rejected" })).status, 409);
    assert.equal((await post(`/signatures/${request.id}/tx`, {})).status, 409);
  });

  it("saves the owner's goal and serves it with the vault (DES-1000)", async () => {
    const goal = { maxBehindHold: -0.05, move: "calm", end: "base" };
    assert.equal((await post(`/vaults/${DEMO_VAULT}/goal`, goal, null)).status, 401);
    const bad = await post(`/vaults/${DEMO_VAULT}/goal`, { ...goal, maxBehindHold: -0.2 });
    assert.equal(bad.status, 400);
    assert.match((bad.body as { error: string }).error, /maxBehindHold must be one of/);
    assert.equal((await post("/vaults/NoSuchVault1111111111111111111111111111111/goal", goal)).status, 404);
    const saved = await post(`/vaults/${DEMO_VAULT}/goal`, goal);
    assert.equal(saved.status, 200);
    assert.equal((saved.body as VaultView["goal"]).source, "owner");
    const vault = (await get(`/vaults/${DEMO_VAULT}`)).body as VaultView;
    assert.equal(vault.goal.maxBehindHold, -0.05);
    assert.equal(vault.goal.source, "owner");
    assert.deepEqual(
      [vault.goal.chosen?.maxBehindHold, vault.goal.chosen?.move, vault.goal.chosen?.end],
      [-0.05, "calm", "base"],
    );
  });

  it("takes the owner's question and serves the chat (DES-1010)", async () => {
    const path = `/vaults/${DEMO_VAULT}/ask`;
    assert.equal((await post(path, { text: "Why?" }, null)).status, 401);
    assert.equal((await post(path, { text: "" })).status, 400);
    assert.equal((await post(path, { text: "x".repeat(501) })).status, 400);
    assert.equal((await post("/vaults/NoSuchVault1111111111111111111111111111111/ask", { text: "Why?" })).status, 404);
    const before = ((await get(`/vaults/${DEMO_VAULT}/chat`)).body as ChatTurn[]).length;
    const asked = await post(path, { text: "How much is it worth?" });
    assert.equal(asked.status, 200);
    const turn = asked.body as ChatTurn;
    assert.deepEqual([turn.question, turn.agent, turn.status], ["How much is it worth?", "kit", "answered"]);
    const chat = (await get(`/vaults/${DEMO_VAULT}/chat`)).body as ChatTurn[];
    assert.equal(chat.length, before + 1);
    assert.equal(chat.at(-1)?.id, turn.id);
    let limited: { status: number; body: unknown } | null = null;
    for (let i = 0; i < 6 && !limited; i++) {
      const res = await post(path, { text: `Again ${i}` });
      if (res.status === 429) limited = res;
    }
    assert.ok(limited, "the sixth question within a minute is refused");
    assert.ok(((limited.body as { retryAfterSec: number }).retryAfterSec ?? 0) > 0);
  });

  it("calls a meeting from the chat's Move it now, and serves the running turn by its id (DES-1011)", async () => {
    t.clock.advance(2); // past the last test's per-minute bound
    const path = `/vaults/${DEMO_VAULT}/ask`;
    assert.equal((await post(path, { text: "Move it now", move: "yes" })).status, 400);
    const plain = await post(path, { text: "Why?", move: false });
    assert.equal(plain.status, 200);
    assert.equal((plain.body as ChatTurn).kind, "question");
    const real = t.agent.council.meet.bind(t.agent.council);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    t.agent.council.meet = async (vault, wake) => {
      await gate;
      return real(vault, wake);
    };
    try {
      const moved = await post(path, { text: "Move it now", move: true });
      assert.equal(moved.status, 202);
      const turn = moved.body as ChatTurn;
      assert.deepEqual([turn.kind, turn.status], ["move", "running"]);
      const busy = await post(path, { text: "Why?" });
      assert.equal(busy.status, 409);
      assert.equal((busy.body as { turn: string }).turn, turn.id);
      release();
      await t.agent.chat.settled();
      const read = await get(`/vaults/${DEMO_VAULT}/chat/${turn.id}`);
      assert.equal(read.status, 200);
      assert.equal((read.body as ChatTurn).status, "answered");
      assert.ok((read.body as ChatTurn).meetingId);
      assert.equal((await get(`/vaults/${DEMO_VAULT}/chat/chat_nothing`)).status, 404);
    } finally {
      release();
      t.agent.council.meet = real;
    }
  });

  it("takes the tier sheet's lower and sends it with the agent's key (DES-1012)", async () => {
    t.clock.advance(2);
    const path = `/vaults/${DEMO_VAULT}/ask`;
    for (const lower of [{ job: "lp" }, { job: "nope", tier: 1 }, { job: "lp", tier: 4 }, "lp", null]) {
      assert.equal((await post(path, { text: "Lower", lower })).status, 400, JSON.stringify(lower));
    }
    const both = await post(path, { text: "Lower", move: true, lower: { job: "lp", tier: 0 } });
    assert.equal(both.status, 400, "move or lower, not both");
    assert.equal((await post(path, { text: "Why?", to: "bob" })).status, 400, "to names an agent");
    assert.equal((await post(path, { text: "Why?", to: 3 })).status, 400);
    const from = t.vault().tiers.rebalance.tier;
    assert.ok(from > 0);
    const res = await post(path, { text: "Rebalance down a tier", lower: { job: "rebalance", tier: from - 1 } });
    assert.equal(res.status, 200);
    const turn = res.body as ChatTurn;
    assert.deepEqual([turn.kind, turn.lower?.from, turn.lower?.to], ["lower", from, from - 1]);
    assert.equal(t.vault().tiers.rebalance.tier, from - 1);
    // A question named with @ is answered by that agent (DES-1013).
    t.clock.advance(61_000);
    const asked = await post(path, { text: "Why that range?", to: "nyx" });
    assert.equal(asked.status, 200);
    assert.deepEqual([(asked.body as ChatTurn).agent, (asked.body as ChatTurn).to], ["nyx", "nyx"]);
  });

  it("answers unknown paths and vaults with 404", async () => {
    assert.equal((await get("/vaults/unknown")).status, 404);
    assert.equal((await get("/nothing")).status, 404);
  });
});

describe("the vault page's reference read (DES-1072)", () => {
  it("answers within its wait when CoinGecko does not answer at all", async () => {
    const t = setup({ referenceWaitMs: 30 });
    t.data.reference = () => new Promise(() => {});
    const started = Date.now();
    const view = await t.agent.vaultView(DEMO_VAULT);
    assert.ok(Date.now() - started < 1_000, "the page does not wait for CoinGecko");
    assert.equal(view.reference.price, null);
    assert.equal(view.reference.label, "CoinGecko ref · could not read");
    assert.equal(view.id, DEMO_VAULT);
  });

  it("keeps a read that lands after the wait for the next page", async () => {
    const t = setup({ referenceWaitMs: 10 });
    const reference = t.data.reference.bind(t.data);
    t.data.reference = () =>
      new Promise<Awaited<ReturnType<typeof reference>>>((resolve) => setTimeout(() => resolve(reference()), 60));
    const late = await t.agent.vaultView(DEMO_VAULT);
    assert.equal(late.reference.price, null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    t.data.reference = () => new Promise(() => {});
    const next = await t.agent.vaultView(DEMO_VAULT);
    assert.ok(next.reference.price !== null && next.reference.price > 0);
    assert.equal(next.reference.label, "CoinGecko ref · 12s ago");
  });

  it("reuses its price for a minute, the chip showing the price's real age, then asks again", async () => {
    const t = setup();
    let calls = 0;
    const reference = t.data.reference.bind(t.data);
    t.data.reference = () => {
      calls += 1;
      return reference();
    };
    const at = (sec: number) =>
      t.clock.set(new Date(Date.parse("2026-12-08T14:00:00.000Z") + sec * 1000).toISOString());
    at(0);
    const first = await t.agent.vaultView(DEMO_VAULT);
    assert.equal(calls, 1);
    assert.equal(first.reference.label, "CoinGecko ref · 12s ago");
    // The page reads again 30 s later: the same price, 30 s older, and no call.
    at(30);
    const reused = await t.agent.vaultView(DEMO_VAULT);
    assert.equal(calls, 1);
    assert.equal(reused.reference.price, first.reference.price);
    assert.equal(reused.reference.label, "CoinGecko ref · 42s ago");
    assert.equal(reused.reference.stale, false);
    at(60);
    const again = await t.agent.vaultView(DEMO_VAULT);
    assert.equal(calls, 2);
    assert.equal(again.reference.label, "CoinGecko ref · 12s ago");
  });

  it("does not reuse a page's price for a meeting, which reads its own", async () => {
    const t = setup();
    let calls = 0;
    const reference = t.data.reference.bind(t.data);
    t.data.reference = () => {
      calls += 1;
      return reference();
    };
    await t.agent.vaultView(DEMO_VAULT);
    assert.equal(calls, 1);
    await t.meet();
    assert.ok(calls >= 2, `${calls}`);
  });
});
