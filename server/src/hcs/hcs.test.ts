import assert from "node:assert/strict";
import { test } from "node:test";
import { brotliCompressSync } from "node:zlib";
import {
  chunkCount,
  decisionEntry,
  encodeEntry,
  HCS_CHUNK_BYTES,
  holdEntry,
  type MeetingRecord,
  parseEntry,
  type RevertedMove,
  referenceGuard,
  revertedEntry,
  type TierChange,
} from "@familiar/shared";
import { Council } from "../agents/council.ts";
import { demoModel } from "../agents/fake.ts";
import { cooldown, NOW, overLimit, smallGain, spike, trendMove, VAULT } from "../agents/scenarios.ts";
import { decodeFromTopic, encodeForTopic, MAX_JSON_BYTES } from "./codec.ts";
import { loadHcsSettings, loadHcsSettingsOrOff, TopicFollower } from "./index.ts";
import { HcsLog, type TopicSubmitter } from "./log.ts";
import { MemoryTopic } from "./memory.ts";
import { lastMeetingOn, MirrorReadError, MirrorTopicReader, PENDING_WINDOW, servedVaultLog } from "./mirror.ts";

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

test("a move's record goes out compressed behind a readable header line, and the Mirror reader joins it back unchanged", async () => {
  const record = await publicRecord();
  assert.equal(record.decision.action, "move");
  // Small Mirror pages, so the chunks of one entry span several pages.
  const { topic, log, reader } = setup(2);
  const plain = encodeEntry(decisionEntry(record));
  const bytes = encodeForTopic(decisionEntry(record));
  assert.ok(plain.length > HCS_CHUNK_BYTES * 25, `the full record is ${plain.length} bytes as JSON`);
  assert.ok(bytes.length * 4 < plain.length, `compressed it is ${bytes.length} bytes`);

  const { ref } = await log.logDecision(record);
  const chunks = chunkCount(bytes);
  assert.ok(chunks > 1 && chunks <= 8, `${chunks} chunks`);
  assert.equal(topic.messages.length, chunks);
  assert.equal(ref, `${TOPIC}@1-${chunks}`);
  for (const m of topic.messages) {
    const chunk = Buffer.from(m.message, "base64");
    assert.ok(chunk.length <= HCS_CHUNK_BYTES);
    // Printable text in every chunk, so HashScan shows each one as text.
    assert.ok(
      chunk.every((b) => b === 0x0a || (b >= 0x20 && b < 0x7f)),
      "printable",
    );
  }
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
  // The first chunk alone already says what the entry is and what it came to.
  const head = Buffer.from(topic.messages[0]?.message ?? "", "base64").toString("utf8");
  assert.deepEqual(JSON.parse(head.slice(0, head.indexOf("\n"))), {
    p: "familiar/1",
    kind: "decision",
    id: record.id,
    chain: record.chain,
    vault: record.vault,
    action: "move",
    outcome: "handed-over",
    z: "br64",
  });
});

test("a hold goes to the topic as a one-message summary; the log keeps its full copy and the vault log serves it", async () => {
  const move = await publicRecord(trendMove);
  const hold = await publicRecord(smallGain);
  assert.equal(hold.decision.action, "hold");
  const { topic, log, reader } = setup();
  await log.logDecision(hold);
  assert.equal(topic.messages.length, 1);
  assert.equal(topic.messages[0]?.chunk_info?.total ?? 1, 1);
  await log.logDecision(move);
  await reader.poll();

  const raw = reader.vault("unichain-sepolia", VAULT);
  assert.deepEqual(
    raw.decisions.map((d) => d.entry.id),
    [move.id],
  );
  assert.equal(raw.holds.length, 1);
  const summary = raw.holds[0]?.entry;
  assert.deepEqual(summary, holdEntry(hold));
  assert.equal(summary?.hold.why, hold.decision.reasons.kit);
  assert.equal(summary?.hold.snapshotHash, hold.snapshotHash);
  assert.equal(summary?.hold.wake, "out-of-range");
  assert.equal(summary?.hold.nyx, hold.nyx.verdict);
  assert.deepEqual(summary?.hold.range, {
    tickLower: hold.decision.from.tickLower,
    tickUpper: hold.decision.from.tickUpper,
  });

  // GET /hcs/vault: the hold in its place on the topic, in full, marked as a summary there.
  const served = servedVaultLog(raw, (id) => log.heldRecord(id));
  assert.deepEqual(
    served.decisions.map((d) => [d.entry.id, d.onTopic]),
    [
      [hold.id, "hold summary"],
      [move.id, undefined],
    ],
  );
  assert.deepEqual(served.decisions[0]?.entry, decisionEntry(hold));
  assert.deepEqual(served.holds, [], "a hold served in full is not served again as a summary");
  // A restarted server no longer has the copy: the hold stays a summary.
  const restarted = servedVaultLog(raw, () => null);
  assert.deepEqual(
    restarted.decisions.map((d) => d.entry.id),
    [move.id],
  );
  assert.equal(restarted.holds.length, 1);
  assert.deepEqual(restarted.holds[0]?.entry, holdEntry(hold));
});

test("a hold summary cuts Kit's reason to fit one message and keeps the rest", async () => {
  const hold = await publicRecord(cooldown);
  const long = "The move pays, but the contract cooldown has not passed yet. ".repeat(40);
  const entry = holdEntry({
    ...hold,
    decision: { ...hold.decision, reasons: { ...hold.decision.reasons, kit: long } },
  });
  assert.ok(encodeEntry(entry).length <= HCS_CHUNK_BYTES);
  assert.ok(entry.hold.why.endsWith("…"));
  assert.ok(long.startsWith(entry.hold.why.slice(0, -1)));
  assert.ok(entry.hold.why.length > 300, `as much of the reason as fits: ${entry.hold.why.length} chars`);
  assert.deepEqual(entry.hold.blocks, [...new Set(hold.decision.blocks.map((g) => g.id))]);
  assert.ok(entry.hold.blocks.includes("cooldown"));
  // A gate that failed for several candidates is named once.
  const twice = holdEntry(await publicRecord(smallGain)).hold.blocks;
  assert.deepEqual(twice, ["economics"]);
  assert.deepEqual(parseEntry(encodeEntry(entry)), entry);
  // Ids far longer than the UUIDs meetings use leave no room even for an empty reason: refused, never two messages.
  assert.throws(() => holdEntry({ ...hold, id: "m".repeat(HCS_CHUNK_BYTES) }), /even without Kit's reason/);
});

test("a hold for a failed reference check carries the check's numbers; other holds do not", async () => {
  const blocked = await publicRecord(spike);
  assert.equal(blocked.decision.action, "hold");
  const entry = holdEntry(blocked);
  assert.ok(entry.hold.blocks.includes("reference-deviation"));
  const guard = entry.hold.reference;
  assert.ok(guard, "the summary keeps the price check");
  assert.equal(guard.passed, false);
  assert.equal(guard.source, "mainnet-replay");
  assert.equal(guard.limit, 0.02);
  assert.ok(
    Math.abs(guard.pool / guard.reference - 1 - guard.deviation) < 1e-9,
    "the gap is the pool against the reference",
  );
  assert.ok(guard.deviation > guard.limit);
  assert.deepEqual(referenceGuard(blocked), guard);
  assert.ok(encodeEntry(entry).length <= HCS_CHUNK_BYTES);
  assert.deepEqual(parseEntry(encodeEntry(entry)), entry);

  // A hold whose price check passed keeps the summary as before.
  const held = await publicRecord(smallGain);
  assert.equal(referenceGuard(held)?.passed, true);
  assert.equal("reference" in holdEntry(held).hold, false);
  // No gate, no card.
  assert.equal(referenceGuard({ ...held, nyx: { ...held.nyx, gates: [] } }), null);
});

test("the log keeps the newest full copies of holds only", async () => {
  const topic = new MemoryTopic({ payer: PAYER });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, keepHolds: 1, log: () => {} });
  const a = await publicRecord(cooldown);
  const b = await publicRecord(smallGain);
  await log.logDecision(a);
  await log.logDecision(b);
  assert.equal(log.heldRecord(a.id), null);
  assert.deepEqual(log.heldRecord(b.id), decisionEntry(b));
  assert.equal(log.heldRecord("unknown"), null);
});

test("the reader takes plain and compressed entries, and skips a compressed one that is broken or does not match", async () => {
  const record = await publicRecord();
  const entry = decisionEntry(record);
  // Entries written before DES-828 are plain JSON.
  assert.deepEqual(decodeFromTopic(encodeEntry(entry)), entry);
  const packed = new TextDecoder().decode(encodeForTopic(entry));
  assert.deepEqual(decodeFromTopic(new TextEncoder().encode(packed)), entry);
  const newline = packed.indexOf("\n");
  const header = JSON.parse(packed.slice(0, newline));
  const body = packed.slice(newline + 1);
  const bytes = (text: string) => new TextEncoder().encode(text);
  const withHeader = (over: Record<string, unknown>) => bytes(`${JSON.stringify({ ...header, ...over })}\n${body}`);
  assert.equal(decodeFromTopic(withHeader({ id: "another-meeting" })), null);
  assert.equal(decodeFromTopic(withHeader({ vault: "0x000000000000000000000000000000000000beef" })), null);
  assert.equal(decodeFromTopic(withHeader({ z: "gzip64" })), null);
  assert.equal(decodeFromTopic(withHeader({ p: "familiar/2" })), null);
  // HashScan shows only the header: one that says another action or outcome than the record is refused.
  assert.equal(decodeFromTopic(withHeader({ action: header.action === "hold" ? "move" : "hold" })), null);
  assert.equal(decodeFromTopic(withHeader({ outcome: `${header.outcome}-not` })), null);
  // A body cut short, one with a stray character, and a header that is not JSON.
  assert.equal(decodeFromTopic(bytes(packed.slice(0, -40))), null);
  assert.equal(decodeFromTopic(bytes(`${packed.slice(0, newline + 1)}!${body}`)), null);
  assert.equal(decodeFromTopic(bytes(`not json\n${body}`)), null);
  // A body that would grow past what the log could ever write is not unpacked in full.
  const huge = brotliCompressSync(Buffer.alloc(8 * 1024 * 1024, 0x20)).toString("base64");
  assert.equal(decodeFromTopic(bytes(`${JSON.stringify(header)}\n${huge}`)), null);
  assert.equal(decodeFromTopic(Uint8Array.from([0xff, 0xfe, 0x0a])), null);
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

test("a reverted move goes out in one message after its decision, and the vault log serves it next to the meeting", async () => {
  const { log, reader } = setup();
  const record = await publicRecord();
  await log.logDecision(record);
  const move: RevertedMove = {
    meetingId: record.id,
    chain: "unichain-sepolia",
    vault: VAULT,
    via: "alone",
    from: { tickLower: 78000, tickUpper: 78600 },
    to: { tickLower: 78300, tickUpper: 78900 },
    txHash: `0x${"5a".repeat(32)}`,
    blockNumber: "41007",
    fee: "27315000000000",
    revert: {
      error: "TierShareExceeded",
      origin: "hook",
      reason:
        "Hook blocked the move (beforeSwap): The rebalancing swap is 12.40% of the vault; this tier may move 10.00% alone",
    },
    at: "2026-12-05T04:00:38.000Z",
  };
  assert.equal(chunkCount(encodeEntry(revertedEntry(move))), 1, "one message");
  const { ref } = await log.logReverted(move);
  assert.match(ref, /^0\.0\.7001@\d+$/);
  await log.logReverted({
    ...move,
    txHash: `0x${"5b".repeat(32)}`,
    vault: "0x000000000000000000000000000000000000beef",
  });
  await reader.poll();

  const mine = reader.vault("unichain-sepolia", VAULT);
  assert.equal(mine.reverted.length, 1);
  assert.deepEqual(mine.reverted[0]?.entry.move, move);
  assert.equal(mine.reverted[0]?.entry.id, `reverted:unichain-sepolia:0x${"5a".repeat(32)}`);
  assert.ok(
    Math.min(...(mine.reverted[0]?.sequenceNumbers ?? [])) > Math.max(...(mine.decisions[0]?.sequenceNumbers ?? [])),
  );
  assert.equal(servedVaultLog(mine, () => null).reverted.length, 1, "GET /hcs/vault serves it");
  assert.equal(lastMeetingOn(mine)?.at, Date.parse(record.startedAt), "a reverted move is not a meeting");

  // A reverted entry whose body does not match its header, or misses what the card needs, is skipped.
  const entry = revertedEntry(move);
  const bytes = (e: unknown) => new TextEncoder().encode(JSON.stringify(e));
  assert.deepEqual(parseEntry(bytes(entry)), entry);
  assert.equal(parseEntry(bytes({ ...entry, chain: "hedera-testnet" })), null);
  assert.equal(parseEntry(bytes({ ...entry, move: { ...move, txHash: null } })), null);
  assert.equal(parseEntry(bytes({ ...entry, move: { ...move, to: null } })), null);
});

test("chunks of two entries that interleave or arrive out of order are joined per entry", async () => {
  const a = await publicRecord(trendMove);
  const b = await publicRecord(overLimit);
  const source = new MemoryTopic({ payer: PAYER });
  // A compressed entry, and B as plain JSON the way entries were written before DES-828.
  await source.submit(TOPIC, encodeForTopic(decisionEntry(a)), 64);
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
  const joinedA = read.find((e) => e.entry.id === a.id);
  assert.ok(joinedA && joinedA.entry.kind === "decision");
  assert.deepEqual(joinedA.entry.record, { ...a, userMessage: null });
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

test("a move whose JSON is over what a reader unpacks is refused before anything is sent", async () => {
  const record = await publicRecord();
  assert.notEqual(record.decision.action, "hold");
  const long = "The price left the range on heavy volume. ".repeat(Math.ceil(MAX_JSON_BYTES / 40));
  const huge = { ...record, decision: { ...record.decision, reasons: { ...record.decision.reasons, kit: long } } };
  // It would compress to a few chunks, so only this check stops it.
  assert.throws(() => encodeForTopic(decisionEntry(huge)), /a reader unpacks/);
  const { topic, log } = setup();
  await assert.rejects(log.logDecision(huge), /a reader unpacks/);
  assert.equal(topic.messages.length, 0);
  assert.match((await log.logDecision(record)).ref, /^0\.0\.7001@1-\d+$/);
});

test("lastMeetingOn: the vault's newest meeting on the topic, a decision or a hold summary, and what woke it", async () => {
  const move = { ...(await publicRecord(trendMove)), startedAt: "2026-12-05T01:00:00.000Z" };
  const hold = { ...(await publicRecord(smallGain)), startedAt: "2026-12-05T02:00:00.000Z" };
  const later = { ...move, id: "m-later", wake: "market-shift" as const, startedAt: "2026-12-05T03:00:00.000Z" };
  const { log, reader } = setup();
  assert.equal(lastMeetingOn(reader.vault("unichain-sepolia", VAULT)), null);
  await log.logDecision(move);
  await log.logDecision(hold);
  await log.logTierChange(tierChange({ at: "2026-12-05T05:00:00.000Z" }));
  await reader.poll();
  // The hold went out as a summary; it is newer than the move.
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT)), {
    at: Date.parse(hold.startedAt),
    wake: hold.wake,
  });
  await log.logDecision(later);
  await reader.poll();
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT)), {
    at: Date.parse(later.startedAt),
    wake: "market-shift",
  });
  assert.equal(lastMeetingOn(reader.vault("hedera-testnet", VAULT)), null, "another chain's log");
});

test("lastMeetingOn: the extra signals a meeting recorded as on come back from a decision and from a hold summary", async () => {
  const hold = {
    ...(await publicRecord(smallGain)),
    wake: "outside" as const,
    wakeOn: "HBAR funding −0.072%/8h",
    signals: ["outside:funding", "goal:80"],
    startedAt: "2026-12-05T02:00:00.000Z",
  };
  const move = {
    ...(await publicRecord(trendMove)),
    id: "m-move",
    signals: ["outside:spot-gap"],
    startedAt: "2026-12-05T03:00:00.000Z",
  };
  const { log, reader } = setup();
  await log.logDecision(hold);
  await reader.poll();
  const summary = reader.vault("unichain-sepolia", VAULT).holds[0]?.entry.hold;
  assert.equal(summary?.wakeOn, "HBAR funding −0.072%/8h");
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT)), {
    at: Date.parse(hold.startedAt),
    wake: "outside",
    signals: ["outside:funding", "goal:80"],
  });
  await log.logDecision(move);
  await reader.poll();
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT)), {
    at: Date.parse(move.startedAt),
    wake: move.wake,
    signals: ["outside:spot-gap"],
  });
});

test("lastMeetingOn: the outside signals a meeting read as alerting count as in hand, even when nothing woke it on them", async () => {
  const outside = {
    at: "2026-12-05T01:59:00.000Z",
    signals: [
      { id: "funding" as const, value: 0.0001, baseline: 0.00001, alert: true, fact: "F9" },
      { id: "spot-gap" as const, value: -0.002, baseline: 0.045, alert: false, fact: "F10" },
    ],
    failed: [],
  };
  // The owner asked: the meeting recorded no wake signals, but Lumen read funding past its line.
  const chat = {
    ...(await publicRecord(smallGain, "Anything I should know?")),
    outside,
    startedAt: "2026-12-05T02:00:00.000Z",
  };
  const { log, reader } = setup();
  await log.logDecision(chat);
  await reader.poll();
  const hold = reader.vault("unichain-sepolia", VAULT).holds[0]?.entry.hold;
  assert.equal(hold?.wake, "user-request");
  assert.equal(hold?.signals, undefined, "no wake signals recorded");
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT))?.signals, ["outside:funding"]);
  // A decision: its recorded signals and the alerting outside ones, each once.
  const move = {
    ...(await publicRecord(trendMove)),
    id: "m-move",
    signals: ["outside:funding", "goal:80"],
    outside: {
      ...outside,
      signals: [...outside.signals, { id: "event" as const, value: 2, baseline: null, alert: true, name: "US CPI" }],
    },
    startedAt: "2026-12-05T03:00:00.000Z",
  };
  await log.logDecision(move);
  await reader.poll();
  assert.deepEqual(lastMeetingOn(reader.vault("unichain-sepolia", VAULT))?.signals, [
    "outside:funding",
    "goal:80",
    "outside:event",
  ]);
});

test("the reader says when a read has reached the end of the topic", async () => {
  const topic = new MemoryTopic({ payer: PAYER, pageSize: 1 });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
    maxPages: 2,
  });
  assert.equal(reader.caughtUp, false, "not read yet");
  for (let i = 0; i < 5; i++) await log.logTierChange(tierChange({ at: `2026-12-05T0${i}:00:00.000Z` }));
  await reader.poll();
  assert.equal(reader.caughtUp, false, "two pages of five");
  assert.equal(reader.status().caughtUp, false);
  await reader.catchUp();
  assert.equal(reader.caughtUp, true);
  assert.equal(reader.status().caughtUp, true);
  // An empty topic is caught up after its first read.
  const empty = setup().reader;
  await empty.poll();
  assert.equal(empty.caughtUp, true);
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
