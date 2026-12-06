import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  type ChainKey,
  encodeOwnerSession,
  type GoalRecord,
  type Hex,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  ownerSessionTypedData,
  type VaultGoal,
} from "@familiar/shared";
import { generatePrivateKey, type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import { HcsLog } from "../hcs/log.ts";
import { MemoryTopic } from "../hcs/memory.ts";
import { MirrorTopicReader } from "../hcs/mirror.ts";
import { createHttpServer } from "../http.ts";
import { GoalBook, type GoalLog, type GoalReading, GoalRefused, type GoalTopic, measureGoal } from "./book.ts";
import type { GoalView } from "./routes.ts";

const CHAIN: ChainKey = "hedera-testnet";
const VAULT: Hex = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const T0 = Date.parse("2026-12-06T01:00:00.000Z");

const careful: VaultGoal = { lossLimit: 0.03, pace: "calm", endToken: "token0" };

/** 18,900 HBAR (8 decimals) and 1,000 USDC (6 decimals) at 0.05: $1,945. */
const reading = (over: Partial<GoalReading> = {}): GoalReading => ({
  amount0: 18_900,
  amount1: 1_000,
  decimals0: 8,
  decimals1: 6,
  symbol0: "HBAR",
  symbol1: "USDC",
  price: 0.05,
  snapshotHash: "0xaa",
  ...over,
});

class Topic implements GoalTopic {
  caughtUp = true;
  goals: GoalRecord[] = [];
  lastGoal(chain: ChainKey, vault: string): GoalRecord | null {
    return this.goals.findLast((g) => g.chain === chain && g.vault.toLowerCase() === vault.toLowerCase()) ?? null;
  }
}

class Log implements GoalLog {
  written: GoalRecord[] = [];
  fail: string | null = null;
  async logGoal(record: GoalRecord) {
    if (this.fail) throw new Error(this.fail);
    this.written.push(record);
    return { ref: `0.0.7@${this.written.length}` };
  }
}

function book(o: { topic?: Topic | null; log?: Log | null; now?: () => number; read?: () => GoalReading } = {}) {
  const lines: string[] = [];
  let read = o.read ?? (() => reading());
  const b = new GoalBook({
    topic: o.topic === undefined ? new Topic() : o.topic,
    log: o.log === undefined ? new Log() : o.log,
    reader: { read: async () => read() },
    now: o.now ?? (() => T0),
    logLine: (line) => lines.push(line),
  });
  return { b, lines, setRead: (r: () => GoalReading) => (read = r) };
}

const refusal = async (p: Promise<unknown>): Promise<GoalRefused> => {
  try {
    await p;
  } catch (error) {
    if (error instanceof GoalRefused) return error;
    throw error;
  }
  assert.fail("expected a refusal");
};

test("goal measure: behind just holding at today's price, the share of the limit, and the end token's progress", () => {
  const record: GoalRecord = {
    chain: CHAIN,
    vault: VAULT,
    goal: careful,
    previous: null,
    baseline: { amount0: "1890000000000", amount1: "1000000000", price: 0.05, at: "2026-12-04T00:00:00.000Z" },
    at: "2026-12-04T00:00:00.000Z",
  };
  // Holding at 0.04: 18,900 x 0.04 + 1,000 = $1,756. The vault now has 20,000 HBAR and 950 USDC: $1,750.
  const status = measureGoal(record, reading({ amount0: 20_000, amount1: 950, price: 0.04 }), "2026-12-06T00:00:00Z");
  assert.ok(status);
  assert.ok(Math.abs(status.vsHold - (1750 / 1756 - 1)) < 1e-12);
  assert.ok(Math.abs(status.used - (1 - 1750 / 1756) / 0.03) < 1e-12);
  assert.equal(status.state, "ok");
  // In HBAR: 18,900 + 1,000 / 0.05 = 38,900 then; 20,000 + 950 / 0.04 = 43,750 now.
  assert.equal(status.endToken?.symbol, "HBAR");
  assert.ok(Math.abs((status.endToken?.from ?? 0) - 38_900) < 1e-6);
  assert.ok(Math.abs((status.endToken?.to ?? 0) - 43_750) < 1e-6);
  // 2.4% behind on a 3% limit is 80%: near. 3% is over.
  const at = (vsHold: number) =>
    measureGoal(record, reading({ amount0: 0, amount1: 1756 * (1 + vsHold), price: 0.04 }), "x");
  assert.equal(at(-0.0239)?.state, "ok");
  assert.equal(at(-0.024)?.state, "near");
  assert.equal(at(-0.03)?.state, "over");
  assert.equal(at(0.01)?.used, 0);
  assert.equal(measureGoal({ ...record, goal: { ...careful, endToken: "any" } }, reading(), "x")?.endToken, null);
  assert.equal(
    measureGoal({ ...record, baseline: { ...record.baseline, amount0: "0", amount1: "0" } }, reading(), "x"),
    null,
  );
});

test("goal book: the first goal takes the vault's tokens as the baseline and goes to HCS before it counts", async () => {
  const log = new Log();
  const { b } = book({ log });
  assert.equal(b.current(CHAIN, VAULT), null);
  const set = await b.set(CHAIN, VAULT, careful);
  assert.equal(set.hcs, "0.0.7@1");
  assert.equal(set.unchanged, false);
  assert.deepEqual(set.record.baseline, {
    amount0: "1890000000000",
    amount1: "1000000000",
    price: 0.05,
    at: "2026-12-06T01:00:00.000Z",
  });
  assert.equal(set.record.previous, null);
  assert.deepEqual(log.written, [set.record]);
  assert.deepEqual(b.current(CHAIN, VAULT), set.record);
  assert.equal(b.rules(CHAIN, VAULT).thresholdMultiple, 3);
  assert.equal(b.status(CHAIN, VAULT)?.vsHold, 0);
});

test("goal book: a tighter goal keeps the first baseline; a looser one, an empty vault or a failed write is refused", async () => {
  let now = T0;
  const log = new Log();
  const { b, setRead } = book({ log, now: () => now });
  const first = await b.set(CHAIN, VAULT, careful);
  now += 60_000;
  setRead(() => reading({ amount0: 30_000, price: 0.04 }));
  const tighter = await b.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01 });
  assert.deepEqual(tighter.record.baseline, first.record.baseline);
  assert.deepEqual(tighter.record.previous, careful);
  const loose = await refusal(b.set(CHAIN, VAULT, { lossLimit: 0.05, pace: "normal", endToken: "token1" }));
  assert.equal(loose.status, 409);
  assert.deepEqual(loose.body.fields, ["lossLimit", "pace"]);
  const same = await b.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01 });
  assert.equal(same.unchanged, true);
  assert.equal(log.written.length, 2);
  log.fail = "INSUFFICIENT_PAYER_BALANCE";
  const failed = await refusal(b.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01, endToken: "token1" }));
  assert.equal(failed.status, 502);
  assert.match(failed.message, /INSUFFICIENT_PAYER_BALANCE/);
  assert.equal(b.current(CHAIN, VAULT)?.goal.endToken, "token0");

  const empty = book({ read: () => reading({ amount0: 0, amount1: 0 }) });
  assert.equal((await refusal(empty.b.set(CHAIN, VAULT, careful))).body.reason, "empty");
});

test("goal book: after a restart the goal comes back from the topic; nothing is set until the topic is read", async () => {
  const log = new Log();
  const before = book({ log });
  await before.b.set(CHAIN, VAULT, careful);
  const topic = new Topic();
  topic.caughtUp = false;
  topic.goals = [...log.written];
  const after = book({ topic, now: () => T0 + 3_600_000 });
  assert.equal(after.b.ready, false);
  assert.equal(after.b.current(CHAIN, VAULT), null);
  assert.equal((await refusal(after.b.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01 }))).status, 503);
  topic.caughtUp = true;
  assert.deepEqual(after.b.current(CHAIN, VAULT), log.written[0]);
  // Still a goal to tighten, and the baseline stays the first one.
  assert.equal((await refusal(after.b.set(CHAIN, VAULT, { ...careful, pace: "normal" }))).status, 409);
  const tighter = await after.b.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01 });
  assert.deepEqual(tighter.record.baseline, log.written[0]?.baseline);
  assert.equal(after.b.current(CHAIN, VAULT)?.goal.lossLimit, 0.01);
  // A status measured against the old goal is not shown for the new one.
  await after.b.refresh(CHAIN, VAULT);
  assert.ok(after.b.status(CHAIN, VAULT));
});

test("goal book: without HCS writing a goal lasts in memory and the log says so", async () => {
  const { b, lines } = book({ log: null, topic: null });
  const set = await b.set(CHAIN, VAULT, careful);
  assert.equal(set.hcs, null);
  assert.ok(lines.some((l) => l.includes("lasts until the server restarts")));
});

// --------------------------------------------------------------------------------------------------- the route

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const routeBook = book();
const view: GoalView = {
  get ready() {
    return routeBook.b.ready;
  },
  current: (c, v) => routeBook.b.current(c, v),
  status: (c, v) => routeBook.b.status(c, v),
  rules: (c, v) => routeBook.b.rules(c, v),
  set: (c, v, g) => routeBook.b.set(c, v, g),
  watches: (_c, v) => v.toLowerCase() === VAULT.toLowerCase(),
  vaultOwner: async (_c, v) => (v.toLowerCase() === VAULT.toLowerCase() ? owner.address : null),
};
const server = createHttpServer({ goals: view });
const off = createHttpServer({ goalsOff: "COUNCIL_MODEL is not set" });
let url = "";
let offUrl = "";

async function session(by: PrivateKeyAccount = owner, chain: ChainKey = CHAIN): Promise<string> {
  const s = newOwnerSession(owner.address, chain, VAULT);
  return encodeOwnerSession({ ...s, signature: await by.signTypedData(ownerSessionTypedData(s)) });
}

before(async () => {
  for (const s of [server, off]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  offUrl = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
});

after(async () => {
  for (const s of [server, off]) await new Promise<void>((resolve) => s.close(() => resolve()));
});

const post = (body: unknown, header: string | null) =>
  fetch(`${url}/goal`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(header ? { [OWNER_SESSION_HEADER]: header } : {}) },
    body: JSON.stringify(body),
  });

test("GET /goal: public; the goal, its status and rules; 404 for a vault not watched, 503 when goals are off", async () => {
  const res = await fetch(`${url}/goal?chain=${CHAIN}&vault=${VAULT.toLowerCase()}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.vault, VAULT);
  assert.equal(body.record, null);
  assert.equal(body.ready, true);
  assert.deepEqual(body.rules, { thresholdMultiple: 2, meetingGapMin: 30, wakeAt: null, stopAt: null, prefer: null });
  const other = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
  assert.equal((await fetch(`${url}/goal?chain=${CHAIN}&vault=${other}`)).status, 404);
  assert.equal((await fetch(`${url}/goal?chain=mainnet&vault=${VAULT}`)).status, 400);
  const down = await fetch(`${offUrl}/goal?chain=${CHAIN}&vault=${VAULT}`);
  assert.equal(down.status, 503);
  assert.equal(((await down.json()) as { reason: string }).reason, "COUNCIL_MODEL is not set");
});

test("POST /goal: only the owner's session sets it; a malformed or looser goal is refused", async () => {
  const body = { chain: CHAIN, vault: VAULT, goal: careful };
  assert.equal((await post(body, null)).status, 401);
  assert.equal((await post(body, await session(stranger))).status, 403);
  assert.equal((await post({ ...body, chain: "unichain-sepolia" }, await session())).status, 403);
  assert.equal((await post({ ...body, goal: { ...careful, until: "2026-12-13" } }, await session())).status, 400);
  const text = await fetch(`${url}/goal`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(text.status, 415);
  assert.equal(routeBook.b.current(CHAIN, VAULT), null);

  const ok = await post(body, await session());
  assert.equal(ok.status, 200);
  const set = (await ok.json()) as { record: GoalRecord; hcs: string; status: { state: string } };
  assert.deepEqual(set.record.goal, careful);
  assert.equal(set.hcs, "0.0.7@1");
  assert.equal(set.status.state, "ok");
  const loose = await post({ ...body, goal: { ...careful, lossLimit: 0.05 } }, await session());
  assert.equal(loose.status, 409);
  assert.deepEqual(await loose.json(), {
    error: "a goal can only be tightened for now",
    reason: "loosens",
    fields: ["lossLimit"],
  });
});

test("goal book on the real log: a goal written to the topic comes back through the Mirror reader after a restart", async () => {
  const topic = new MemoryTopic({ payer: "0.0.11716147" });
  const log = new HcsLog({ topicId: "0.0.7001", submitter: topic, log: () => {} });
  const reader = () =>
    new MirrorTopicReader({
      mirrorUrl: "https://mirror.test/",
      topicId: "0.0.7001",
      payer: "0.0.11716147",
      fetch: topic.fetch,
    });
  const r1 = reader();
  await r1.catchUp();
  const first = new GoalBook({
    topic: r1,
    log,
    reader: { read: async () => reading() },
    now: () => T0,
    logLine: () => {},
  });
  await first.set(CHAIN, VAULT, careful);
  // Another vault's goal and a later change of this one, both on the topic.
  await log.logGoal({
    ...(first.current(CHAIN, VAULT) as GoalRecord),
    vault: "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
  });
  const later = new GoalBook({
    topic: reader(),
    log,
    reader: { read: async () => reading() },
    now: () => T0 + 1,
    logLine: () => {},
  });
  // The new process's reader has not read the topic yet.
  assert.equal(later.ready, false);
  const restarted = reader();
  const book2 = new GoalBook({
    topic: restarted,
    log,
    reader: { read: async () => reading() },
    now: () => T0 + 60_000,
    logLine: () => {},
  });
  await restarted.catchUp();
  assert.equal(book2.ready, true);
  assert.deepEqual(book2.current(CHAIN, VAULT.toLowerCase() as Hex)?.goal, careful);
  await book2.set(CHAIN, VAULT, { ...careful, lossLimit: 0.01 });
  const third = reader();
  await third.catchUp();
  assert.equal(third.lastGoal(CHAIN, VAULT)?.goal.lossLimit, 0.01);
  assert.deepEqual(third.lastGoal(CHAIN, VAULT)?.previous, careful);
  assert.equal(third.lastGoal("unichain-sepolia", VAULT), null);
});
