import assert from "node:assert/strict";
import { test } from "node:test";
import type { HcsEntry, MeetingRecord, Tier } from "@familiar/shared";
import {
  aloneLimit,
  currentTier,
  feeText,
  filterRows,
  hcsLabel,
  holdGuard,
  holdOutside,
  type LocalTierChange,
  ledgerCounts,
  ledgerRows,
  meetingGuard,
  meetingItems,
  meetingOutside,
  notSentReason,
  parseTierCommand,
  readVaultLog,
  revertedFor,
  revertedRanges,
  revertLabel,
  revertLine,
  revertWhy,
  stampAfter,
  tierEventText,
  tierMove,
  type VaultLog,
  wakeChip,
} from "./council-log.ts";

type DecisionEntry = Extract<HcsEntry, { kind: "decision" }>;
type HoldEntry = Extract<HcsEntry, { kind: "hold" }>;
type TierChangeEntry = Extract<HcsEntry, { kind: "tier-change" }>;

const fmt = (r: [number, number]) => `${r[0]}–${r[1]}`;
const VAULT = "0x000000000000000000000000000000000000fa01";

const n = (value: number) => ({ value, unit: "usd", fact: "f", tool: "move_economics" });

/** A scored candidate with every number the score card prints. */
function candidate(id: string, lower: number, upper: number) {
  return {
    id,
    priceLower: n(lower),
    priceUpper: n(upper),
    expectedFees: n(10),
    expectedLvr: n(2),
    moveCost: n(id === "hold" ? 0 : 1),
    score: n(7),
    gainOverHold: n(id === "hold" ? 0 : 3),
    threshold: n(id === "hold" ? 0 : 2),
  };
}

/** Only the fields the screens read; the rest of MeetingRecord is not read here. */
function meeting(id: string, at: string, route: "execute" | "signature" | "none", tier: Tier): DecisionEntry {
  const record = {
    id,
    outcome: route === "none" ? "held" : route === "signature" ? "signature-requested" : "handed-over",
    wake: "near-edge",
    startedAt: at,
    statements: [],
    analysis: { statement: { agent: "lumen", text: "", citations: [] } },
    nyx: { verdict: "pass", gates: [] },
    candidates: [candidate("hold", 1, 2), candidate("spot", 3, 4)],
    facts: [{ label: "vault value", value: 1000 }],
    decision: {
      route,
      action: route === "none" ? "hold" : "move",
      candidate: route === "none" ? "hold" : "spot",
      tier,
      preset: 3,
      decidedAt: at,
      reasons: { kit: "" },
      blocks: [],
      numbers: { moveAmount: null, limit: null },
    },
  } as unknown as MeetingRecord;
  return { kind: "decision", record } as DecisionEntry;
}

function logged<E extends HcsEntry>(entry: E, seq: number[]) {
  return {
    entry,
    topicId: "0.0.11718992",
    transactionId: `0.0.11716147@${seq[0]}.0`,
    sequenceNumbers: seq,
    consensusTimestamp: "0",
  };
}

function tierChange(at: string, from: Tier, to: Tier, by: "scorer" | "owner"): TierChangeEntry {
  return {
    kind: "tier-change",
    change: { chain: "unichain-sepolia", vault: VAULT, from, to, by, at, reason: by === "scorer" ? "worse" : null },
  } as unknown as TierChangeEntry;
}

const LOG: VaultLog = {
  decisions: [
    logged(meeting("m1", "2026-12-04T01:00:00Z", "execute", 2), [1, 2, 3]),
    logged(meeting("m2", "2026-12-04T03:00:00Z", "signature", 2), [10]),
    logged(meeting("m3", "2026-12-04T05:00:00Z", "none", 2), [20]),
  ],
  holds: [],
  tierChanges: [logged(tierChange("2026-12-04T02:00:00Z", 3, 2, "scorer"), [5])],
  reverted: [],
};

/** A hold's one-message summary, as the topic has it once the server no longer keeps the full record. */
function holdSummary(id: string, at: string, tier: Tier): HoldEntry {
  return {
    p: "familiar/1",
    kind: "hold",
    id,
    chain: "unichain-sepolia",
    vault: VAULT,
    hold: {
      wake: "out-of-range",
      startedAt: at,
      decidedAt: at,
      tier,
      preset: 3,
      range: { tickLower: -600, tickUpper: 600 },
      snapshotHash: "0xabc",
      nyx: "pass",
      blocks: ["economics"],
      why: "Moving would cost more than it earns.",
    },
  } as unknown as HoldEntry;
}

const LOCAL: LocalTierChange[] = [
  { chain: "unichain-sepolia", vault: VAULT, from: 2, to: 1, signed: false, at: "2026-12-04T04:00:00Z" },
];

test("parseTierCommand reads English and Korean tier requests and ignores the rest", () => {
  assert.equal(parseTierCommand("tier 0"), 0);
  assert.equal(parseTierCommand("Drop to Tier 1 please"), 1);
  assert.equal(parseTierCommand("raise to tier3"), 3);
  assert.equal(parseTierCommand("단계 0으로"), 0);
  assert.equal(parseTierCommand("2단계로 올려 줘"), 2);
  assert.equal(parseTierCommand("set tier 2."), 2);
  assert.equal(parseTierCommand("단계 1로 내려 줘"), 1);
  for (const no of [
    "why this range?",
    "what does tier 3 allow?",
    "is tier 2 safer than tier 3",
    "13단계",
    "tier 4",
    "tier",
    "attier 1",
    "",
    "move 3%",
  ]) {
    assert.equal(parseTierCommand(no), null, no);
  }
});

test("tierMove: lowering is instant, raising needs a signature", () => {
  assert.equal(tierMove(2, 0), "lower");
  assert.equal(tierMove(1, 3), "raise");
  assert.equal(tierMove(2, 2), "same");
});

test("hcsLabel shows a single sequence or the chunk range", () => {
  assert.equal(hcsLabel([64]), "HCS #64");
  assert.equal(hcsLabel([3, 1, 2]), "HCS #1–3");
  assert.equal(hcsLabel([]), "HCS");
});

test("currentTier takes the newest change from the topic or this browser", () => {
  assert.equal(currentTier(LOG, LOCAL, 3), 1);
  assert.equal(currentTier(LOG, [], 3), 2);
  assert.equal(
    currentTier({ decisions: LOG.decisions, holds: [], tierChanges: [], reverted: [] }, [], 3),
    2,
    "last decision's tier",
  );
  assert.equal(currentTier(null, [], 3), 3, "fallback");
});

test("hold summaries count as meetings: numbered with the full ones, last calls, tier and the ledger", () => {
  const log: VaultLog = {
    ...LOG,
    holds: [
      logged(holdSummary("h1", "2026-12-04T02:30:00Z", 2), [8]),
      logged(holdSummary("h2", "2026-12-04T06:00:00Z", 1), [30]),
    ],
    tierChanges: [],
  };
  assert.deepEqual(
    meetingItems(log).map((m) => [m.kind, m.id]),
    [
      ["full", "m1"],
      ["held", "h1"],
      ["full", "m2"],
      ["full", "m3"],
      ["held", "h2"],
    ],
  );
  assert.equal(currentTier(log, [], 3), 1, "the newest meeting is a summary: its tier");
  const rows = ledgerRows("unichain-sepolia", log, [], fmt);
  assert.equal(rows.length, 5);
  const newest = rows[0];
  assert.equal(newest?.meetingId, "h2");
  assert.deepEqual(
    [newest?.kind, newest?.by, newest?.what, newest?.unscored],
    ["alone", "agents", "Held the range", "Held · not scored"],
  );
  assert.equal(newest?.hcs?.label, "HCS #30");
  assert.equal(newest?.hcs?.url, "https://hashscan.io/testnet/transaction/0.0.11716147@30.0");
});

test("ledgerRows puts newest first and tells alone, signed and tier changes apart", () => {
  const rows = ledgerRows("unichain-sepolia", LOG, LOCAL, fmt);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.by]),
    [
      ["alone", "agents"],
      ["tier", "owner"],
      ["signed", "owner"],
      ["tier", "scorer"],
      ["alone", "agents"],
    ],
  );
  assert.equal(rows[0]?.what, "Held the range");
  assert.equal(rows[0]?.unscored, "Held · not scored");
  assert.equal(rows[2]?.what, "Asked you to sign · move to 3–4");
  assert.equal(rows[4]?.hcs?.label, "HCS #1–3");
  assert.equal(rows[4]?.hcs?.url, "https://hashscan.io/testnet/transaction/0.0.11716147@1.0");
  assert.equal(rows[1]?.hcs, null, "a browser-only change has no proof link");
  assert.equal(rows[3]?.what, "Tier 3 → 2 · by results");
});

test("ledgerCounts counts the moves alone or via a signature; a hold is a meeting only", () => {
  assert.deepEqual(ledgerCounts(ledgerRows("unichain-sepolia", LOG, LOCAL, fmt)), {
    meetings: 3,
    held: 1,
    alone: 1,
    signed: 1,
  });
  const log: VaultLog = {
    ...LOG,
    holds: [
      logged(holdSummary("h1", "2026-12-04T02:30:00Z", 2), [8]),
      logged(holdSummary("h2", "2026-12-04T06:00:00Z", 1), [30]),
    ],
  };
  const rows = ledgerRows("unichain-sepolia", log, LOCAL, fmt);
  assert.deepEqual(
    rows.filter((r) => r.held).map((r) => r.meetingId),
    ["h2", "m3", "h1"],
    "full holds and hold summaries alike",
  );
  assert.deepEqual(ledgerCounts(rows), { meetings: 5, held: 3, alone: 1, signed: 1 });
  assert.deepEqual(
    filterRows(rows, "alone").map((r) => r.meetingId),
    ["h2", "m3", "h1", "m1"],
    "the Alone filter keeps the holds, as in the design",
  );
  assert.deepEqual(ledgerCounts([]), { meetings: 0, held: 0, alone: 0, signed: 0 });
});

test("filterRows keeps only the asked kind", () => {
  const rows = ledgerRows("unichain-sepolia", LOG, LOCAL, fmt);
  assert.equal(filterRows(rows, "all").length, 5);
  assert.deepEqual(
    filterRows(rows, "alone").map((r) => r.meetingId),
    ["m3", "m1"],
  );
  assert.deepEqual(
    filterRows(rows, "signed").map((r) => r.meetingId),
    ["m2"],
  );
  assert.equal(filterRows(rows, "tier").length, 2);
});

test("tierEventText names who changed the tier", () => {
  assert.equal(tierEventText({ from: 2, to: 3, by: "owner", signed: true }), "Tier 2 → 3 · you signed");
  assert.equal(tierEventText({ from: 2, to: 1, by: "owner", signed: false }), "Tier 2 → 1 · you");
});

test("aloneLimit gives dollars when the value is known, else the share", () => {
  assert.equal(aloneLimit(0, 1000), "You sign every move");
  assert.equal(aloneLimit(2, 1000), "up to $250");
  assert.equal(aloneLimit(3, null), "up to 50% of the vault");
});

test("stampAfter puts new chat after a log that runs ahead of the wall clock", () => {
  const now = Date.parse("2026-12-04T00:00:00Z");
  const ahead = Date.parse("2026-12-05T03:00:00Z");
  assert.equal(stampAfter(ahead, now), "2026-12-05T03:00:01.000Z");
  assert.equal(stampAfter(ahead, now, 2), "2026-12-05T03:00:01.002Z");
  assert.equal(stampAfter(0, now), "2026-12-04T00:00:00.000Z", "a log behind the clock changes nothing");
});

test("ledger rows say what happened: asked you, not that you signed", () => {
  const rows = ledgerRows("unichain-sepolia", LOG, LOCAL, fmt);
  assert.deepEqual(
    rows.map((r) => [r.pill[0], r.who]),
    [
      ["Alone", "Agents alone"],
      ["Tier change", "You"],
      ["Asked you", "Waiting for your signature"],
      ["Tier change", "Scorer"],
      ["Alone", "Agents alone"],
    ],
  );
});

test("readVaultLog keeps readable entries and skips the rest", () => {
  const broken = logged(meeting("bad", "2026-12-04T06:00:00Z", "execute", 2), [30]);
  (broken.entry.record.decision as { tier: unknown }).tier = 7;
  const noStatements = logged(meeting("old", "2026-12-04T07:00:00Z", "execute", 2), [31]);
  (noStatements.entry.record as { statements?: unknown }).statements = undefined;
  const badChange = logged(tierChange("not a time", 3, 2, "scorer"), [32]);
  const read = readVaultLog({
    decisions: [...LOG.decisions, broken, noStatements],
    tierChanges: [...LOG.tierChanges, badChange],
  });
  assert.ok(read);
  assert.equal(read.log.decisions.length, 3);
  assert.equal(read.log.tierChanges.length, 1);
  assert.equal(read.skipped, 3);
  assert.equal(readVaultLog({ error: "server_unreachable" }), null);
  assert.equal(readVaultLog(null), null);
});

test("readVaultLog skips entries missing numbers or parts the meeting cards print", () => {
  type Rec = Record<string, unknown> & { candidates: Record<string, unknown>[]; statements: unknown[] };
  const broken = (id: string, seq: number, spoil: (r: Rec) => void) => {
    const l = logged(meeting(id, "2026-12-04T06:00:00Z", "execute", 2), [seq]);
    spoil(l.entry.record as unknown as Rec);
    return l;
  };
  const read = readVaultLog({
    decisions: [
      ...LOG.decisions,
      broken("no-fees", 40, (r) => {
        r.candidates[1] = { ...r.candidates[1], expectedFees: null };
      }),
      broken("no-gain", 41, (r) => {
        r.candidates[1] = { ...r.candidates[1], gainOverHold: undefined };
      }),
      broken("odd-candidate", 42, (r) => {
        r.candidates[1] = { ...r.candidates[1], id: "elsewhere" };
      }),
      broken("bad-fact", 43, (r) => {
        r.facts = [null];
      }),
      broken("bad-citation", 44, (r) => {
        r.statements = [{ agent: "kit", text: "", citations: [null] }];
      }),
      broken("odd-agent", 45, (r) => {
        r.statements = [{ agent: "someone", text: "", citations: [] }];
      }),
    ],
    tierChanges: LOG.tierChanges,
  });
  assert.ok(read);
  assert.deepEqual(
    read.log.decisions.map((d) => d.entry.record.id),
    ["m1", "m2", "m3"],
  );
  assert.equal(read.skipped, 6);
});

test("readVaultLog keeps a hold candidate without a gain over hold", () => {
  const l = logged(meeting("hold-only", "2026-12-04T06:00:00Z", "none", 2), [50]);
  const c = (l.entry.record.candidates as unknown as Record<string, unknown>[])[0];
  if (c) {
    c.gainOverHold = undefined;
    c.threshold = undefined;
  }
  const read = readVaultLog({ decisions: [l], tierChanges: [] });
  assert.equal(read?.log.decisions.length, 1);
});

test("readVaultLog reads the hold summaries in `holds`: one served in full stays a decision, a broken one is skipped", () => {
  const summary = logged(holdSummary("h1", "2026-12-04T06:00:00Z", 2), [30]);
  const alsoFull = logged(holdSummary("m3", "2026-12-04T05:00:00Z", 2), [20]);
  const broken = logged(holdSummary("h2", "2026-12-04T07:00:00Z", 2), [31]);
  (broken.entry.hold as { tier: unknown }).tier = 9;
  const noReason = logged(holdSummary("h3", "2026-12-04T08:00:00Z", 2), [32]);
  (noReason.entry.hold as { why?: unknown }).why = undefined;
  const read = readVaultLog({
    decisions: LOG.decisions,
    holds: [summary, alsoFull, broken, noReason],
    tierChanges: LOG.tierChanges,
  });
  assert.ok(read);
  assert.deepEqual(
    read.log.holds.map((h) => h.entry.id),
    ["h1"],
  );
  assert.equal(read.log.decisions.length, 3);
  assert.equal(read.skipped, 2, "the two broken summaries; the one served in full is not skipped");
  // A server from before hold summaries sends no `holds`.
  assert.deepEqual(readVaultLog({ decisions: [], tierChanges: [] })?.log.holds, []);
});

test("the price check card reads a failed check from a full meeting or a hold summary, and nothing it cannot print", () => {
  const fact = (id: string, label: string, value: number, unit: string, tool: string) => ({
    id,
    label,
    value,
    unit,
    tool,
    call: "c1",
  });
  const gate = (passed: boolean, facts: unknown) => ({
    id: "reference-deviation",
    candidate: null,
    passed,
    effect: "hold",
    reason: "Pool price deviates",
    facts,
  });
  const record = (g: unknown) =>
    ({
      nyx: { verdict: "oppose", gates: [g] },
      reference: { source: "mainnet-replay", price: null, deviation: null, age: null },
      facts: [
        fact("F1", "pool price vs reference", 0.08, "ratio", "reference_price"),
        fact("F2", "largest gap allowed", 0.02, "ratio", "reference_price"),
        fact("F3", "reference price (mainnet-replay)", 3000, "price", "reference_price"),
        fact("A1", "pool price", 3240, "price", "pool_state"),
      ],
    }) as unknown as MeetingRecord;
  const expected = {
    source: "mainnet-replay",
    pool: 3240,
    reference: 3000,
    deviation: 0.08,
    limit: 0.02,
    passed: false,
  };
  assert.deepEqual(meetingGuard(record(gate(false, ["F1", "F2", "F3", "A1"]))), expected);
  // A gate the log check let through without its fact ids, or missing a number: no card.
  assert.equal(meetingGuard(record(gate(false, undefined))), null);
  assert.equal(meetingGuard(record(gate(false, ["F1", "F2", "F3"]))), null);

  const summary = holdSummary("h1", "2026-12-04T06:00:00Z", 2).hold;
  assert.equal(holdGuard(summary), null, "a hold without a failed price check");
  assert.deepEqual(holdGuard({ ...summary, reference: expected } as typeof summary), expected);
  for (const broken of [
    { ...expected, source: "coingecko" },
    { ...expected, pool: Number.NaN },
    { ...expected, limit: "2%" },
    "8%",
  ]) {
    assert.equal(holdGuard({ ...summary, reference: broken } as unknown as typeof summary), null);
  }
});

test("the not-sent reason is Kit's failed execute_move error, and nothing from a malformed record", () => {
  const error = "the executor refused the move: the vault refuses the move: The cooldown after the last move runs";
  const record = (outcome: string, toolCalls: unknown) => ({ outcome, toolCalls }) as unknown as MeetingRecord;
  const refused = { tool: "execute_move", ok: false, output: null, error };
  assert.equal(notSentReason(record("not-sent", [{ tool: "pool_state", ok: true }, refused])), error);
  assert.equal(notSentReason(record("sent", [refused])), null, "only a move that was not sent");
  assert.equal(notSentReason(record("not-sent", [{ ...refused, ok: true }])), null, "a call that worked");
  assert.equal(notSentReason(record("not-sent", [{ ...refused, error: "" }])), null, "no text");
  // The log check does not read the tool calls: a missing list, a non-list or an odd element gives no reason.
  for (const toolCalls of [undefined, null, "execute_move", { tool: "execute_move" }]) {
    assert.equal(notSentReason(record("not-sent", toolCalls)), null);
  }
  assert.equal(notSentReason(record("not-sent", [null, 7, refused])), error, "odd elements are skipped");
});

test("readVaultLog reads reverted moves; the card finds a meeting's latest one and names who stopped it", () => {
  const move = (meetingId: string, at: string, revert: unknown) => ({
    meetingId,
    chain: "unichain-sepolia",
    vault: VAULT,
    via: "alone",
    from: { tickLower: 77000, tickUpper: 79000 },
    to: { tickLower: 77500, tickUpper: 79500 },
    txHash: `0x${"ab".repeat(32)}`,
    blockNumber: "123",
    fee: "111236709517326",
    revert,
    at,
  });
  const hook = {
    error: "SignatureRequired",
    origin: "hook",
    reason: "At Tier 0 every move needs the owner's signature",
  };
  const entry = (m: ReturnType<typeof move>) =>
    ({
      p: "familiar/hcs/1",
      kind: "reverted",
      id: `reverted:unichain-sepolia:${m.txHash}`,
      chain: m.chain,
      vault: VAULT,
      move: m,
    }) as unknown as HcsEntry;
  const first = logged(entry(move("m1", "2026-12-04T01:01:00Z", null)), [40]);
  const again = logged(entry(move("m1", "2026-12-04T01:05:00Z", hook)), [41]);
  const other = logged(entry(move("owner_1", "2026-12-04T01:06:00Z", hook)), [42]);
  const broken = [
    move("m1", "2026-12-04T01:07:00Z", { ...hook, origin: "elsewhere" }),
    { ...move("m1", "2026-12-04T01:07:00Z", null), txHash: "0x12" },
    { ...move("m1", "2026-12-04T01:07:00Z", null), fee: "1.5" },
    { ...move("m1", "2026-12-04T01:07:00Z", null), to: null },
    { ...move("m1", "2026-12-04T01:07:00Z", null), chain: "mainnet" },
  ].map((m, i) => logged(entry(m as ReturnType<typeof move>), [50 + i]));
  const read = readVaultLog({ ...LOG, reverted: [again, first, other, ...broken] });
  assert.ok(read);
  assert.equal(read.log.reverted.length, 3);
  assert.equal(read.skipped, broken.length);
  assert.equal(revertedFor(read.log, "m1")?.entry.move.at, "2026-12-04T01:05:00Z", "the latest one");
  assert.equal(revertedFor(read.log, "m2"), null);
  // A server from before reverted entries sends none.
  assert.deepEqual(readVaultLog({ decisions: [], tierChanges: [] })?.log.reverted, []);

  const m = again.entry.kind === "reverted" ? again.entry.move : null;
  assert.ok(m);
  assert.equal(revertLabel(m), "Blocked by vault hook");
  assert.equal(revertLabel({ ...m, revert: { ...hook, origin: "vault" } } as typeof m), "Blocked by the vault");
  // The price moved while it landed: the vault's own price checks read as the design's plain "Reverted", and Kit speaks.
  const slipped = {
    ...m,
    revert: { error: "SlippageExceeded", origin: "vault", reason: "Vault blocked the move: Slippage limit hit: x" },
  } as typeof m;
  assert.equal(revertLabel(slipped), "Reverted");
  assert.deepEqual(revertLine(slipped), { agent: "kit", text: "It didn’t go through: slippage limit hit: x." });
  assert.equal(revertLabel({ ...m, revert: { ...hook, origin: "pool-manager" } } as typeof m), "Reverted");
  assert.equal(revertLabel({ ...m, revert: null }), "Reverted");
  assert.deepEqual(revertLine(m), {
    agent: "nyx",
    text: "The vault hook stopped it on chain: at Tier 0 every move needs the owner's signature.",
  });
  assert.equal(revertLine({ ...m, revert: null }).agent, "kit");
  assert.equal(revertWhy(m), "At Tier 0 every move needs the owner's signature", "the pill says who");
  const gas = { error: "OutOfGas", origin: "unknown", reason: "The move ran out of gas" } as const;
  assert.equal(revertWhy({ ...m, revert: gas }), "The move ran out of gas", "no prefix to drop");
  assert.deepEqual(revertLine({ ...m, revert: gas }), {
    agent: "kit",
    text: "It didn’t go through: the move ran out of gas.",
  });
  assert.equal(revertWhy({ ...m, revert: null }), null);
  assert.equal(feeText("unichain-sepolia", m.fee), "0.000111 ETH");

  // The card's ranges: a scored range prints the meeting's prices, another is read from its ticks.
  const scored = {
    candidates: [
      { ...candidate("hold", 2700, 3000), range: { tickLower: 77000, tickUpper: 79000 } },
      { ...candidate("spot", 2800, 3100), range: { tickLower: 77500, tickUpper: 79500 } },
    ],
  } as unknown as MeetingRecord;
  const atTicks = (t: { tickLower: number; tickUpper: number }): [number, number] => [t.tickLower, t.tickUpper];
  assert.deepEqual(revertedRanges(scored, m, atTicks), { tried: [2800, 3100], kept: [2700, 3000] });
  const shrunk = { ...m, to: { tickLower: 77200, tickUpper: 79200 } };
  assert.deepEqual(revertedRanges(scored, shrunk, atTicks), { tried: [77200, 79200], kept: [2700, 3000] });
  const noRanges = { candidates: [candidate("spot", 2800, 3100)] } as unknown as MeetingRecord;
  assert.deepEqual(revertedRanges(noRanges, m, atTicks).tried, [77500, 79500], "a candidate without ticks");
  assert.equal(feeText("hedera-testnet", "2500000000000000000"), "2.5 HBAR");
  assert.equal(feeText("hedera-testnet", "0"), "0 HBAR");
  assert.equal(feeText("unichain-sepolia", "300000000000"), "0.0000003 ETH", "a tiny L2 fee, not 3e-7");
  assert.equal(feeText("unichain-sepolia", "31234"), "0.0000000000000312 ETH");
  assert.equal(feeText("unichain-sepolia", "1"), "0.000000000000000001 ETH");
  assert.equal(feeText("hedera-testnet", "12000000000000000000"), "12 HBAR");
});

test("the Woke on chip: the server's text or the reason's name, colored by kind", () => {
  assert.deepEqual(wakeChip("outside", "HBAR funding −0.048%/8h, 9.7× its 7-day average"), {
    kind: "outside",
    text: "Woke on: HBAR funding −0.048%/8h, 9.7× its 7-day average",
  });
  assert.deepEqual(wakeChip("near-edge", "0.80% from the range edge"), {
    kind: "price",
    text: "Woke on: 0.80% from the range edge",
  });
  assert.deepEqual(wakeChip("goal", null), { kind: "goal", text: "Woke on: goal at risk" });
  assert.deepEqual(wakeChip("user-request", "you asked"), { kind: "chat", text: "Woke on: you asked" });
  assert.deepEqual(wakeChip("signature-result"), { kind: "chat", text: "Woke on: your signature came back" });
  // A meeting from before wakeOn, or an odd value: the reason's name.
  assert.equal(wakeChip("out-of-range").text, "Woke on: out of range");
  assert.equal(wakeChip("market-shift", 42).text, "Woke on: market moved");
  assert.equal(wakeChip("routine", "  ").text, "Woke on: scheduled check");
  assert.equal(wakeChip("new-vault").kind, "price");
  // Never longer than the server may write.
  const long = wakeChip("outside", "x".repeat(200)).text;
  assert.equal(Array.from(long).length, "Woke on: ".length + 60);
  assert.ok(long.endsWith("…"));
});

test("readVaultLog reads meetings and hold summaries that outside or goal signals woke", () => {
  const out = logged(meeting("o1", "2026-12-04T06:00:00Z", "none", 2), [40]);
  (out.entry.record as { wake: string }).wake = "outside";
  const goal = logged(meeting("g1", "2026-12-04T07:00:00Z", "none", 2), [41]);
  (goal.entry.record as { wake: string }).wake = "goal";
  const odd = logged(meeting("x1", "2026-12-04T08:00:00Z", "none", 2), [42]);
  (odd.entry.record as { wake: string }).wake = "constructor";
  const hold = logged(holdSummary("h1", "2026-12-04T09:00:00Z", 2), [43]);
  (hold.entry.hold as { wake: string }).wake = "outside";
  const read = readVaultLog({ decisions: [out, goal, odd], holds: [hold], tierChanges: [] });
  assert.ok(read);
  assert.deepEqual(
    read.log.decisions.map((d) => d.entry.record.wake),
    ["outside", "goal"],
  );
  assert.equal(read.log.holds.length, 1);
  assert.equal(read.skipped, 1, "a wake that is not a reason, even one every object has");
});

/** A full meeting on a chain, with an outside read as the record keeps it. */
function onChain(chain: string, outside?: unknown): MeetingRecord {
  const record = meeting("m", "2026-12-06T03:00:00Z", "none", 2).record;
  return { ...record, chain, ...(outside === undefined ? {} : { outside }) } as MeetingRecord;
}

const READ = {
  at: "2026-12-06T02:59:00Z",
  signals: [
    { id: "funding", value: -0.00006, baseline: 0.0000062, alert: true, fact: "F1" },
    { id: "open-interest", value: 0.04, baseline: 1_234_000, alert: false, fact: "F2" },
    { id: "spot-gap", value: -0.0042, baseline: 0.04537, alert: false, fact: "F3" },
    { id: "event", value: 14.2, baseline: null, alert: false, name: "US CPI release", fact: "F4" },
  ],
  failed: [],
};

test("the outside box: one line per signal with its source; Unichain says the signals are off", () => {
  const read = meetingOutside(onChain("hedera-testnet", READ));
  assert.ok(read && read.kind === "read");
  assert.deepEqual(
    read.rows.map((r) => [r.name, r.value, r.source, r.alert]),
    [
      ["HBAR perp funding", "−0.048% / 8h · spiking", "Hyperliquid · 9.7× its 7-day average", true],
      ["HBAR perp open interest", "+4% in 1h", "Hyperliquid · $1.23M open", false],
      ["Pool vs. Coinbase", "−0.4%", "Coinbase HBAR-USD · 0.0454", false],
      ["US CPI release", "in 14h", "Economic calendar", false],
    ],
  );
  assert.deepEqual(meetingOutside(onChain("unichain-sepolia")), { kind: "off" });
  assert.deepEqual(meetingOutside(onChain("unichain-sepolia", READ)), { kind: "off" }, "never shown for the replay");
  assert.equal(meetingOutside(onChain("hedera-testnet")), null, "a meeting from before outside signals");
  assert.equal(meetingOutside(onChain("hedera-testnet", null)), null, "the read failed as a whole");
  assert.equal(meetingOutside(onChain("toString", READ)), null, "not a chain");
  const bad = { ...READ, signals: [{ ...READ.signals[0], value: "0.1" }] };
  assert.equal(meetingOutside(onChain("hedera-testnet", bad)), null, "a read the card cannot print");
});

test("the outside box names a source that did not answer, and prints each signal once", () => {
  const read = meetingOutside(
    onChain("hedera-testnet", {
      at: READ.at,
      signals: [READ.signals[3], READ.signals[3], { id: "event", value: -0.25, baseline: null, alert: true }],
      failed: ["hyperliquid", "coinbase", "hyperliquid", "toString"],
    }),
  );
  assert.ok(read && read.kind === "read");
  assert.deepEqual(
    read.rows.map((r) => [r.key, r.name, r.value, r.source]),
    [
      ["event", "US CPI release", "in 14h", "Economic calendar"],
      ["failed-hyperliquid", "HBAR perp market", "Not read", "Hyperliquid did not answer · left out"],
      ["failed-coinbase", "Pool vs. Coinbase", "Not read", "Coinbase did not answer · left out"],
    ],
  );
  const after = meetingOutside(
    onChain("hedera-testnet", {
      at: READ.at,
      signals: [{ id: "event", value: -0.25, baseline: null, alert: true }],
      failed: [],
    }),
  );
  assert.ok(after && after.kind === "read");
  assert.deepEqual(
    after.rows.map((r) => [r.name, r.value, r.alert]),
    [["Next US release", "out 15 min ago", true]],
  );
  // Quiet funding with no average: no ratio, no "spiking"; a flat gap has no sign.
  const quiet = meetingOutside(
    onChain("hedera-testnet", {
      at: READ.at,
      signals: [
        { id: "funding", value: 0.0000125, baseline: null, alert: false },
        { id: "spot-gap", value: 0.00001, baseline: null, alert: false },
        { id: "event", value: 80, baseline: null, alert: false, name: "FOMC rate decision" },
      ],
      failed: [],
    }),
  );
  assert.ok(quiet && quiet.kind === "read");
  assert.deepEqual(
    quiet.rows.map((r) => [r.value, r.source]),
    [
      ["+0.010% / 8h", "Hyperliquid"],
      ["0.0%", "Coinbase HBAR-USD"],
      ["in 3 days", "Economic calendar"],
    ],
  );
});

test("a hold summary's outside signals print as the same lines; ones the card cannot print are left out", () => {
  const h = holdSummary("h1", "2026-12-06T03:00:00Z", 2).hold;
  assert.deepEqual(holdOutside(h), [], "a summary from before outside signals");
  const withOutside = {
    ...h,
    outside: [
      { id: "funding", value: -0.00006, baseline: 0.0000062, alert: true },
      { id: "spot-gap", value: "x", baseline: null, alert: true },
      { id: "news", value: 1, baseline: null, alert: true },
    ],
  } as typeof h;
  assert.deepEqual(
    holdOutside(withOutside).map((r) => [r.key, r.value]),
    [["funding", "−0.048% / 8h · spiking"]],
  );
  assert.deepEqual(holdOutside({ ...h, outside: "x" } as unknown as typeof h), []);
});
