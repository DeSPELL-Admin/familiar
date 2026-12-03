import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chunkCount,
  decisionEntry,
  encodeEntry,
  HCS_CHUNK_BYTES,
  type MeetingRecord,
  parseEntry,
  type TierChange,
} from "@familiar/shared";
import { Council } from "../agents/council.ts";
import { demoModel } from "../agents/fake.ts";
import { NOW, overLimit, trendMove, VAULT } from "../agents/scenarios.ts";
import { loadHcsSettings, loadHcsSettingsOrOff, TopicFollower } from "./index.ts";
import { HcsLog, type TopicSubmitter } from "./log.ts";
import { MemoryTopic } from "./memory.ts";
import { MirrorReadError, MirrorTopicReader, PENDING_WINDOW } from "./mirror.ts";

const TOPIC = "0.0.7001";
const PAYER = "0.0.11716147";

/** The public copy the council hands its HCS port for one meeting of the scenario. */
async function publicRecord(make = trendMove, userMessage?: string): Promise<MeetingRecord> {
  const s = make();
  const council = new Council({ ports: s.world.ports(), model: demoModel(), now: () => NOW });
  await council.meet(userMessage ? { ...s.request, wake: "user-request", userMessage } : s.request);
  const record = s.world.logged.at(-1);
  assert.ok(record, "the council logged the meeting");
  return record;
}

function setup(pageSize = 100) {
  const topic = new MemoryTopic({ payer: PAYER, pageSize });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test/",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
  });
  return { topic, log, reader };
}

function tierChange(over: Partial<TierChange> = {}): TierChange {
  return {
    chain: "unichain-sepolia",
    vault: VAULT,
    from: 3,
    to: 2,
    by: "scorer",
    reason: "Three scored decisions in a row did worse than holding",
    meetings: ["m-1", "m-2", "m-3"],
    txHash: null,
    at: "2026-12-05T04:00:00.000Z",
    ...over,
  };
}

test("a meeting record over 1024 bytes goes out in chunks and the Mirror reader joins it back unchanged", async () => {
  const record = await publicRecord();
  // Small Mirror pages, so the chunks of one entry span several pages.
  const { topic, log, reader } = setup(7);
  const bytes = encodeEntry(decisionEntry(record));
  assert.ok(bytes.length > HCS_CHUNK_BYTES * 10, `the full record is ${bytes.length} bytes`);

  const { ref } = await log.logDecision(record);
  const chunks = chunkCount(bytes);
  assert.equal(topic.messages.length, chunks);
  assert.equal(ref, `${TOPIC}@1-${chunks}`);
  for (const m of topic.messages) assert.ok(Buffer.from(m.message, "base64").length <= HCS_CHUNK_BYTES);
  const firstTx = topic.messages[0]?.chunk_info?.initial_transaction_id;
  assert.ok(topic.messages.every((m) => m.chunk_info?.initial_transaction_id === firstTx));

  const read = await reader.poll();
  assert.equal(read.length, 1);
  const [logged] = read;
  assert.ok(logged);
  assert.deepEqual(logged.entry, decisionEntry(record));
  assert.deepEqual(
    logged.sequenceNumbers,
    Array.from({ length: chunks }, (_, i) => i + 1),
  );
  assert.equal(logged.transactionId, `${PAYER}@${firstTx?.transaction_valid_start}`);
  assert.equal(logged.bytes, bytes.length);
  // The first chunk alone already says what the entry is.
  const head = Buffer.from(topic.messages[0]?.message ?? "", "base64").toString("utf8");
  assert.ok(head.startsWith(`{"p":"familiar/1","kind":"decision","id":"${record.id}"`), head.slice(0, 80));
});

test("the logged decision carries the input hash, the three agents' reasons, tool results, action, tier and wake", async () => {
  const record = await publicRecord();
  const { log, reader } = setup();
  await log.logDecision(record);
  const [logged] = await reader.poll();
  assert.ok(logged && logged.entry.kind === "decision");
  const r = logged.entry.record;
  assert.match(r.snapshotHash, /^0x[0-9a-f]{64}$/);
  assert.equal(r.decision.snapshotHash, r.snapshotHash);
  for (const agent of ["lumen", "nyx", "kit"] as const) assert.ok(r.decision.reasons[agent].length > 0, agent);
  assert.deepEqual(
    r.statements.map((s) => s.agent),
    ["lumen", "nyx", "kit"],
  );
  assert.ok(r.toolCalls.length > 5 && r.toolCalls.every((c) => c.output !== undefined));
  assert.ok(r.facts.length > 10);
  assert.equal(r.decision.action, "move");
  assert.equal(r.decision.tier, 3);
  assert.equal(r.wake, "near-edge");
  assert.equal(r.outcome, "handed-over");
});

test("the owner's chat text never reaches the topic", async () => {
  const secret = "move it now, my seed is in the notes app";
  const record = await publicRecord(trendMove, secret);
  assert.equal(record.userMessage, null, "the council's public copy already drops it");
  const { topic, log, reader } = setup();
  // Even a record that still has it (a caller bypassing the council) is cleaned by the log.
  await log.logDecision({ ...record, userMessage: secret });
  const all = Buffer.concat(topic.messages.map((m) => Buffer.from(m.message, "base64"))).toString("utf8");
  assert.ok(!all.includes(secret));
  const [logged] = await reader.poll();
  assert.ok(logged && logged.entry.kind === "decision");
  assert.equal(logged.entry.record.userMessage, null);
});

test("tier changes record who changed the tier, and the reader serves a vault's decisions and tier changes", async () => {
  const { log, reader } = setup();
  const record = await publicRecord();
  await log.logDecision(record);
  await log.logTierChange(tierChange());
  await log.logTierChange(
    tierChange({
      from: 2,
      to: 1,
      by: "owner",
      reason: "The owner lowered the tier",
      meetings: [],
      at: "2026-12-05T05:00:00.000Z",
    }),
  );
  await log.logTierChange(tierChange({ vault: "0x000000000000000000000000000000000000beef" }));
  await reader.poll();

  const mine = reader.vault("unichain-sepolia", VAULT.toUpperCase().replace("0X", "0x"));
  assert.equal(mine.decisions.length, 1);
  assert.equal(mine.decisions[0]?.entry.record.id, record.id);
  assert.deepEqual(
    mine.tierChanges.map((t) => [t.entry.change.by, t.entry.change.from, t.entry.change.to]),
    [
      ["scorer", 3, 2],
      ["owner", 2, 1],
    ],
  );
  assert.deepEqual(mine.tierChanges[0]?.entry.change.meetings, ["m-1", "m-2", "m-3"]);
  assert.equal(reader.lastTierChange("unichain-sepolia", VAULT)?.by, "owner");
  assert.equal(reader.vault("hedera-testnet", VAULT).tierChanges.length, 0);
});

test("chunks of two entries that interleave or arrive out of order are joined per entry", async () => {
  const a = await publicRecord(trendMove);
  const b = await publicRecord(overLimit);
  const source = new MemoryTopic({ payer: PAYER });
  await source.submit(TOPIC, encodeEntry(decisionEntry(a)), 64);
  await source.submit(TOPIC, encodeEntry(decisionEntry(b)), 64);
  const aChunks = source.messages.filter(
    (m) => m.chunk_info?.initial_transaction_id === source.messages[0]?.chunk_info?.initial_transaction_id,
  );
  const bChunks = source.messages.filter((m) => !aChunks.includes(m));
  // Interleave the two sets, with B's chunks reversed.
  const reversed = [...bChunks].reverse();
  const mixed = aChunks
    .flatMap((m, i) => (reversed[i] ? [m, reversed[i]] : [m]))
    .concat(reversed.slice(aChunks.length));

  const topic = new MemoryTopic({ payer: PAYER });
  for (const m of mixed)
    topic.push({ message: m.message, payer_account_id: m.payer_account_id, chunk_info: m.chunk_info ?? null });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
  });
  const read = await reader.poll();
  assert.deepEqual(read.map((e) => e.entry.id).sort(), [a.id, b.id].sort());
  const joinedB = read.find((e) => e.entry.id === b.id);
  assert.ok(joinedB && joinedB.entry.kind === "decision");
  assert.deepEqual(joinedB.entry.record, { ...b, userMessage: null });
});

test("an entry whose chunks are still arriving waits for the rest; a write that failed half way stays pending", async () => {
  const record = await publicRecord();
  const { topic, log, reader } = setup();
  topic.failAfterChunks = 3;
  await assert.rejects(log.logDecision(record), /chunk 4 of/);
  assert.deepEqual(await reader.poll(), []);
  assert.equal(reader.status().pendingChunks, 3);

  // The retry writes the whole entry again under a new first transaction id; it is read once.
  await log.logDecision(record);
  const read = await reader.poll();
  assert.equal(read.length, 1);
  assert.equal(read[0]?.entry.id, record.id);
  assert.equal(reader.status().pendingChunks, 3);
  assert.equal(reader.entries().length, 1);
});

test("reads continue from the last sequence number", async () => {
  const { log, reader } = setup(2);
  await log.logTierChange(tierChange());
  assert.equal((await reader.poll()).length, 1);
  assert.equal((await reader.poll()).length, 0);
  await log.logTierChange(tierChange({ from: 2, to: 1, at: "2026-12-05T06:00:00.000Z" }));
  const next = await reader.poll();
  assert.equal(next.length, 1);
  assert.equal(next[0]?.sequenceNumbers[0], 2);
  assert.equal(reader.status().lastSequence, 2);
});

test("another payer's messages, foreign JSON, broken chunk sets and repeated entries are skipped", async () => {
  const { topic, log, reader } = setup();
  const entry = encodeEntry({
    p: "familiar/1",
    kind: "tier-change",
    id: "tier:x",
    chain: "unichain-sepolia",
    vault: VAULT,
    change: tierChange(),
  });
  const single = (payer: string, bytes: Uint8Array | string) => ({
    message: Buffer.from(bytes).toString("base64"),
    payer_account_id: payer,
    chunk_info: null,
  });
  topic.push(single("0.0.666", entry));
  topic.push(single(PAYER, '{"hello":"world"}'));
  topic.push(single(PAYER, "not json"));
  const initial = { account_id: PAYER, nonce: 0, scheduled: false, transaction_valid_start: "1.000000001" };
  topic.push({
    ...single(PAYER, entry.slice(0, 10)),
    chunk_info: { initial_transaction_id: initial, number: 1, total: 2 },
  });
  topic.push({
    ...single(PAYER, entry.slice(0, 10)),
    chunk_info: { initial_transaction_id: initial, number: 1, total: 2 },
  });
  await log.logTierChange(tierChange());
  await log.logTierChange(tierChange());

  const read = await reader.poll();
  assert.equal(read.length, 1);
  assert.deepEqual(reader.status().skipped, { payer: 1, unreadable: 2, chunks: 2, duplicate: 1 });
});

test("an entry over the chunk limit is refused before anything is sent, and later entries still go out", async () => {
  const topic = new MemoryTopic({ payer: PAYER });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, maxChunks: 2, log: () => {} });
  const record = await publicRecord();
  await assert.rejects(log.logDecision(record), /over 2 chunks/);
  assert.equal(topic.messages.length, 0);
  assert.match((await log.logTierChange(tierChange())).ref, /^0\.0\.7001@1$/);
});

test("parseEntry refuses a decision whose header does not match its record", async () => {
  const record = await publicRecord();
  const good = decisionEntry(record);
  assert.ok(parseEntry(encodeEntry(good)));
  assert.equal(parseEntry(encodeEntry({ ...good, vault: "0x000000000000000000000000000000000000beef" })), null);
  assert.equal(parseEntry(encodeEntry({ ...good, p: "familiar/2" } as never)), null);
  assert.equal(
    parseEntry(encodeEntry({ ...good, kind: "tier-change", change: { ...tierChange(), to: 7 } } as never)),
    null,
  );
});

test("settings: HEDERA_ACCOUNT_ID is required with a topic, other networks are refused, and a bad value turns HCS off", () => {
  assert.equal(loadHcsSettings({}), null);
  assert.deepEqual(loadHcsSettings({ HEDERA_TOPIC_ID: TOPIC, HEDERA_ACCOUNT_ID: PAYER }), {
    topicId: TOPIC,
    mirrorUrl: "https://testnet.mirrornode.hedera.com",
    accountId: PAYER,
    pollSeconds: 10,
  });
  assert.throws(() => loadHcsSettings({ HEDERA_TOPIC_ID: TOPIC }), /HEDERA_ACCOUNT_ID is not set/);
  assert.throws(
    () =>
      loadHcsSettings({
        HEDERA_TOPIC_ID: TOPIC,
        HEDERA_ACCOUNT_ID: PAYER,
        HEDERA_MIRROR_NODE_URL: "https://mainnet.mirrornode.hedera.com",
      }),
    /testnet/,
  );
  assert.deepEqual(loadHcsSettingsOrOff({}), { settings: null, reason: "HEDERA_TOPIC_ID is not set" });
  const off = loadHcsSettingsOrOff({ HEDERA_TOPIC_ID: TOPIC, HEDERA_ACCOUNT_ID: "0xabc" });
  assert.equal(off.settings, null);
  assert.ok("reason" in off && /HEDERA_ACCOUNT_ID must look like/.test(off.reason));
  const poll = loadHcsSettingsOrOff({ HEDERA_TOPIC_ID: TOPIC, HEDERA_ACCOUNT_ID: PAYER, HCS_POLL_SECONDS: "0.5" });
  assert.ok("reason" in poll && /HCS_POLL_SECONDS/.test(poll.reason));
});

test("the ref spans the lowest to highest chunk sequence even when chunks reach consensus out of order", async () => {
  const backwards: TopicSubmitter = {
    submit: async () => ({ transactionId: `${PAYER}@1796300000.000000001`, sequenceNumbers: [105, 104, 103] }),
  };
  const log = new HcsLog({ topicId: TOPIC, submitter: backwards, log: () => {} });
  assert.equal((await log.logTierChange(tierChange())).ref, `${TOPIC}@103-105`);
});

test("catchUp reads past the page limit of one poll", async () => {
  const topic = new MemoryTopic({ payer: PAYER, pageSize: 1 });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
    maxPages: 2,
  });
  for (let i = 0; i < 5; i++) await log.logTierChange(tierChange({ at: `2026-12-05T0${i}:00:00.000Z` }));
  assert.equal((await reader.catchUp()).length, 5);
  assert.equal(reader.status().lastSequence, 5);
  assert.deepEqual(await reader.catchUp(), []);
});

test("a chunk set that never completes is dropped once the topic has moved PENDING_WINDOW messages past it", async () => {
  const { topic, log, reader } = setup();
  const initial = { account_id: PAYER, transaction_valid_start: "1796300000.000000001" };
  topic.push({
    message: "e30=",
    payer_account_id: PAYER,
    chunk_info: { initial_transaction_id: initial, number: 1, total: 2 },
  });
  await reader.poll();
  assert.equal(reader.status().pendingChunks, 1);
  for (let i = 0; i <= PENDING_WINDOW; i++) topic.push({ message: "e30=", payer_account_id: PAYER });
  await reader.catchUp();
  assert.equal(reader.status().pendingChunks, 0);
  assert.equal(reader.status().skipped.chunks, 1);
  await log.logTierChange(tierChange());
  assert.equal((await reader.poll()).length, 1);
});

test("a page that fails part way still hands back the entries finished before it", async () => {
  const topic = new MemoryTopic({ payer: PAYER, pageSize: 1 });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  await log.logTierChange(tierChange());
  await log.logTierChange(tierChange({ at: "2026-12-05T05:00:00.000Z" }));
  let calls = 0;
  const flaky: typeof fetch = async (input, init) =>
    ++calls === 2 ? new Response("busy", { status: 503 }) : topic.fetch(input, init);
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test",
    topicId: TOPIC,
    payer: PAYER,
    fetch: flaky,
  });
  const error = await reader.poll().then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(error instanceof MirrorReadError);
  assert.match(error.message, /503/);
  assert.equal(error.entries.length, 1);
  assert.equal((await reader.poll()).length, 1);
  assert.equal(reader.entries().length, 2);
});

test("the in-memory mirror answers eq:N with message N only", async () => {
  const { topic, log } = setup();
  await log.logTierChange(tierChange());
  await log.logTierChange(tierChange({ at: "2026-12-05T05:00:00.000Z" }));
  const res = await topic.fetch(`https://mirror.test/api/v1/topics/${TOPIC}/messages?sequencenumber=eq:1`);
  const body = (await res.json()) as { messages: { sequence_number: number }[] };
  assert.deepEqual(
    body.messages.map((m) => m.sequence_number),
    [1],
  );
});

test("TopicFollower stopped and started again while a read is in flight runs one loop", async () => {
  const topic = new MemoryTopic({ payer: PAYER });
  let reads = 0;
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const counting: typeof fetch = async (input, init) => {
    reads++;
    if (reads === 1) await gate;
    return topic.fetch(input, init);
  };
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test",
    topicId: TOPIC,
    payer: PAYER,
    fetch: counting,
  });
  const follower = new TopicFollower(reader, 1);
  follower.start();
  await new Promise((r) => setTimeout(r, 5));
  const stopped = follower.stop();
  follower.start();
  release();
  await stopped;
  await new Promise((r) => setTimeout(r, 1100));
  await follower.stop();
  // First loop: 1 read, stopped. Second loop: 1 read at start, 1 a second later. Two loops would read more often.
  assert.ok(reads <= 3, `reads ${reads}`);
});
