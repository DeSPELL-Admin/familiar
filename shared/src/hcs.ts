/**
 * What Familiar writes to its Hedera Consensus Service topic (DES-820), and how to read it back.
 *
 * One topic holds both chains' council decisions and every tier change, so anyone can replay the log from the Mirror
 * Node and recompute the scores that raised or lowered a vault's tier. Each entry is one JSON document. HCS takes 1024
 * bytes per message, so a longer document goes out as several chunks (the SDK's own chunking: every chunk carries the
 * first chunk's transaction id, its number and the total) and the reader joins them in order before parsing.
 *
 * What a meeting leaves on the topic depends on what it decided (DES-828, to keep the topic's cost down):
 * - a move (sent, handed to the owner's signature, or not sent): the full record, a `decision` entry. The server writes
 *   it compressed behind a readable header line (server `hcs/codec.ts`); it is the same JSON once read back.
 * - a hold: a one-message summary, a `hold` entry (`holdEntry`). Holds are never scored, so nothing is recomputed
 *   from them.
 * A move that was sent and then reverted on chain gets one more entry, `reverted` (`revertedEntry`): the decision says
 * it was handed to the executor, this says what became of it.
 *
 * The log is public and permanent: no owner chat text, no keys, no RPC URLs. Decisions are the council's public copy
 * (`userMessage` is always null), and tier-change reasons are written by code.
 */
import type { ChainKey, ReferencePriceSource } from "./chains.ts";
import type { DecodedRevert, Fact, GateId, MeetingRecord, TickRange, WakeReason } from "./decision.ts";
import { type GoalRecord, isVaultGoal } from "./goal.ts";
import type { OutsideSignal } from "./outside.ts";
import { isTier, type PresetId, type Tier } from "./policy.ts";
import type { Hex } from "./snapshot.ts";

/** Tag on every entry. A reader skips entries with any other tag. */
export const HCS_PROTOCOL = "familiar/1";

/** Bytes per HCS message (SDK `CHUNK_SIZE`). */
export const HCS_CHUNK_BYTES = 1024;

/** Most chunks one entry may take (64 KiB). A full meeting record is about 32 chunks as JSON, 5 to 7 compressed. */
export const HCS_MAX_CHUNKS = 64;

/**
 * Who changed a vault's tier.
 * - scorer: the scorer (T10) lowered or proposed a tier from the scored decisions on this topic.
 * - owner: the vault owner, by chat ("lower my tier") or by signing a raise.
 */
export type TierChangeBy = "scorer" | "owner";

export interface TierChange {
  chain: ChainKey;
  vault: Hex;
  from: Tier;
  to: Tier;
  by: TierChangeBy;
  /** Plain English written by code. Never the owner's chat text: the log is public. */
  reason: string;
  /** Meeting ids of the scored decisions the scorer based the change on; [] for the owner. */
  meetings: string[];
  /** The transaction that changed the tier on chain, when there is one. */
  txHash: Hex | null;
  /** ISO time of the change. */
  at: string;
}

/**
 * A meeting that kept the range, in one HCS message. The full record stays with the server that ran it (served by
 * `GET /hcs/vault` while it remembers it); the topic keeps what was decided and why.
 */
export interface HoldSummary {
  wake: WakeReason;
  /** `MeetingRecord.wakeOn`, when the meeting had one. */
  wakeOn?: string | null;
  /** `MeetingRecord.signals`: the extra wake signals on when it was called, read back after a restart. */
  signals?: string[];
  startedAt: string;
  decidedAt: string;
  tier: Tier;
  preset: PresetId;
  /** The range the council kept. */
  range: TickRange;
  /** The pool snapshot the meeting read. */
  snapshotHash: Hex;
  /** Nyx's verdict. */
  nyx: "pass" | "oppose";
  /** Gates that failed, each named once (a gate checked per candidate can fail for several), if any. */
  blocks: GateId[];
  /** Kit's reason, cut to fit the message (ending in "…" when cut). */
  why: string;
  /** The reference price check's numbers, only when that check failed (the meeting held for a possible manipulation). */
  reference?: ReferenceGuard;
  /**
   * What Lumen read outside the pool (`MeetingRecord.outside` signals, numbers to 4 significant digits, no fact ids).
   * Only the signals past their alert line when all of them do not fit the message; none when even those do not.
   */
  outside?: OutsideSignal[];
}

/** A meeting's reference price check as numbers (Nyx's `reference-deviation` gate), for the price check card. */
export interface ReferenceGuard {
  source: ReferencePriceSource;
  /** The pool's price, quote per base. */
  pool: number;
  /** The reference price, quote per base. */
  reference: number;
  /** The gap, |pool / reference - 1|. */
  deviation: number;
  /** The largest gap allowed. */
  limit: number;
  passed: boolean;
}

/**
 * The reference price check of a meeting: the `reference-deviation` gate and the four facts it cites (the gap, the
 * largest gap allowed, the reference and the pool price; `reference_price` in server/src/agents/tools.ts). Null when
 * the meeting has no such gate (no reference price) or a cited number is missing.
 */
export function referenceGuard(record: Pick<MeetingRecord, "nyx" | "facts" | "reference">): ReferenceGuard | null {
  const gate = record.nyx.gates.find((g) => g.id === "reference-deviation");
  const source = record.reference?.source;
  if (!gate || !source) return null;
  const cited = record.facts.filter((f) => gate.facts.includes(f.id));
  const value = (match: (f: Fact) => boolean) => cited.find(match)?.value;
  const deviation = value((f) => f.tool === "reference_price" && f.label === "pool price vs reference");
  const limit = value((f) => f.tool === "reference_price" && f.label === "largest gap allowed");
  const reference = value((f) => f.tool === "reference_price" && f.unit === "price");
  const pool = value((f) => f.tool === "pool_state" && f.unit === "price");
  if (deviation === undefined || limit === undefined || reference === undefined || pool === undefined) return null;
  return { source, pool, reference, deviation, limit, passed: gate.passed };
}

/**
 * A move that was sent and that the chain reverted. A reverted transaction changes nothing in the vault: its range
 * and funds stay as they were, and only the network fee is spent.
 */
export interface RevertedMove {
  /** The meeting that decided the move, or the id of the request that sent it when no meeting did. */
  meetingId: string;
  chain: ChainKey;
  vault: Hex;
  /** "alone": the agent sent it within the tier; "signature": the owner's signed approval, sent by the agent wallet. */
  via: "alone" | "signature";
  /** The vault's range when the move was sent, which it still has. */
  from: TickRange;
  /** The range the move tried. */
  to: TickRange;
  txHash: Hex;
  blockNumber: string;
  /** What the transaction paid for gas (gas used x effective gas price), in the chain's smallest native unit. */
  fee: string;
  /**
   * Why it reverted: the transaction run again on the state after its block, decoded like a simulation's revert. Null
   * when that run went through or the node gave no revert data.
   */
  revert: Pick<DecodedRevert, "error" | "origin" | "reason"> | null;
  /** ISO time the receipt was read. */
  at: string;
}

/**
 * One entry. The header fields (`p`, `kind`, `id`, `chain`, `vault`) come first in the JSON, so the first chunk on
 * HashScan already says what the entry is.
 */
export type HcsEntry =
  | {
      p: typeof HCS_PROTOCOL;
      kind: "decision";
      /** The meeting id (`MeetingRecord.id`). */
      id: string;
      chain: ChainKey;
      vault: Hex;
      record: MeetingRecord;
    }
  | {
      p: typeof HCS_PROTOCOL;
      kind: "hold";
      /** The meeting id (`MeetingRecord.id`). */
      id: string;
      chain: ChainKey;
      vault: Hex;
      hold: HoldSummary;
    }
  | {
      p: typeof HCS_PROTOCOL;
      kind: "tier-change";
      /** `tier:<chain>:<vault>:<at>`. */
      id: string;
      chain: ChainKey;
      vault: Hex;
      change: TierChange;
    }
  | {
      p: typeof HCS_PROTOCOL;
      kind: "goal";
      /** `goal:<chain>:<vault>:<at>`. */
      id: string;
      chain: ChainKey;
      vault: Hex;
      goal: GoalRecord;
    }
  | {
      p: typeof HCS_PROTOCOL;
      kind: "reverted";
      /** `reverted:<chain>:<txHash>`. */
      id: string;
      chain: ChainKey;
      vault: Hex;
      move: RevertedMove;
    };

export type HcsEntryKind = HcsEntry["kind"];
export type DecisionEntry = Extract<HcsEntry, { kind: "decision" }>;
export type HoldEntry = Extract<HcsEntry, { kind: "hold" }>;
export type TierChangeEntry = Extract<HcsEntry, { kind: "tier-change" }>;
export type RevertedEntry = Extract<HcsEntry, { kind: "reverted" }>;
export type GoalEntry = Extract<HcsEntry, { kind: "goal" }>;

export function decisionEntry(record: MeetingRecord): DecisionEntry {
  return {
    p: HCS_PROTOCOL,
    kind: "decision",
    id: record.id,
    chain: record.chain,
    vault: record.vault,
    // The owner's chat text never goes to the public log, whatever the caller passed.
    record: { ...record, userMessage: null },
  };
}

/** An outside signal as the hold summary keeps it: no fact id, numbers to 4 significant digits. */
function compactSignal({ fact: _, ...signal }: OutsideSignal): OutsideSignal {
  const round = (x: number) => Number(x.toPrecision(4));
  return { ...signal, value: round(signal.value), baseline: signal.baseline === null ? null : round(signal.baseline) };
}

/** How much of Kit's reason a hold summary keeps before it leaves out the quiet outside signals. */
export const HOLD_WHY_MIN = 160;

/**
 * The one-message summary of a hold (`record.decision.action === "hold"`). Kit's reason is cut, at a character
 * boundary, until the whole entry fits one HCS message. Before it is cut under `HOLD_WHY_MIN` characters, the quiet
 * outside signals are left out (the alerting ones stay); when even an empty reason does not fit with those, none are
 * kept. Throws when even that does not fit (ids far longer than the UUIDs meetings use), so a hold is always one
 * message.
 */
export function holdEntry(record: MeetingRecord): HoldEntry {
  const d = record.decision;
  const guard = referenceGuard(record);
  const signals = (record.outside?.signals ?? []).map(compactSignal);
  let outside = signals;
  const entry = (why: string): HoldEntry => ({
    p: HCS_PROTOCOL,
    kind: "hold",
    id: record.id,
    chain: record.chain,
    vault: record.vault,
    hold: {
      wake: record.wake,
      ...(record.wakeOn ? { wakeOn: record.wakeOn } : {}),
      ...(record.signals?.length ? { signals: record.signals } : {}),
      startedAt: record.startedAt,
      decidedAt: d.decidedAt,
      tier: d.tier,
      preset: d.preset,
      range: { tickLower: d.from.tickLower, tickUpper: d.from.tickUpper },
      snapshotHash: record.snapshotHash,
      nyx: record.nyx.verdict,
      blocks: [...new Set(d.blocks.map((g) => g.id))],
      why,
      ...(guard && !guard.passed ? { reference: guard } : {}),
      ...(outside.length ? { outside } : {}),
    },
  });
  const fits = (e: HcsEntry) => encodeEntry(e).length <= HCS_CHUNK_BYTES;
  const whole = entry(d.reasons.kit);
  if (fits(whole)) return whole;
  const chars = Array.from(d.reasons.kit);
  const cut = (n: number) => entry(`${chars.slice(0, n).join("").trimEnd()}…`);
  // Kit's reason keeps HOLD_WHY_MIN characters before the quiet outside signals go; the alerting ones go only when not
  // even the bare header fits with them.
  if (!fits(cut(Math.min(chars.length, HOLD_WHY_MIN)))) outside = signals.filter((s) => s.alert);
  if (!fits(cut(0))) outside = [];
  if (!fits(cut(0))) {
    throw new Error(`hold ${record.id}: the summary is over ${HCS_CHUNK_BYTES} bytes even without Kit's reason`);
  }
  // With fewer signals the whole reason may fit: then nothing is cut.
  const uncut = entry(d.reasons.kit);
  if (fits(uncut)) return uncut;
  // The longest prefix that fits: fits(cut(lo)) holds throughout, starting from the bare header cut(0).
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cut(mid))) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

export function tierChangeEntry(change: TierChange): HcsEntry {
  return {
    p: HCS_PROTOCOL,
    kind: "tier-change",
    id: `tier:${change.chain}:${change.vault.toLowerCase()}:${change.at}`,
    chain: change.chain,
    vault: change.vault,
    change,
  };
}

/** The owner's goal for a vault (DES-932, `goal.ts`). The server reads the last one per vault back after a restart. */
export function goalEntry(record: GoalRecord): GoalEntry {
  return {
    p: HCS_PROTOCOL,
    kind: "goal",
    id: `goal:${record.chain}:${record.vault.toLowerCase()}:${record.at}`,
    chain: record.chain,
    vault: record.vault,
    goal: record,
  };
}

export function revertedEntry(move: RevertedMove): RevertedEntry {
  return {
    p: HCS_PROTOCOL,
    kind: "reverted",
    id: `reverted:${move.chain}:${move.txHash.toLowerCase()}`,
    chain: move.chain,
    vault: move.vault,
    move,
  };
}

/** The entry as the bytes written to the topic (UTF-8 JSON, no whitespace). */
export function encodeEntry(entry: HcsEntry): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(entry));
}

/** How many HCS messages the entry takes. */
export function chunkCount(bytes: Uint8Array): number {
  return Math.max(1, Math.ceil(bytes.length / HCS_CHUNK_BYTES));
}

/**
 * Parses a joined entry. Returns null for anything that is not a Familiar entry this reader understands (another
 * protocol tag, a missing header field, or a body that does not match the header), so a stray message cannot break
 * the read.
 */
export function parseEntry(bytes: Uint8Array): HcsEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.p !== HCS_PROTOCOL) return null;
  const { kind, id, chain, vault } = raw;
  if (typeof id !== "string" || typeof chain !== "string" || typeof vault !== "string") return null;
  if (kind === "decision") {
    const record = raw.record;
    if (!isObject(record) || record.id !== id || record.chain !== chain || record.vault !== vault) return null;
    if (!isObject(record.decision)) return null;
    return raw as HcsEntry;
  }
  if (kind === "hold") {
    const hold = raw.hold;
    if (!isObject(hold) || typeof hold.why !== "string" || typeof hold.startedAt !== "string") return null;
    if (!isTier(hold.tier) || !isObject(hold.range) || !Array.isArray(hold.blocks)) return null;
    return raw as HcsEntry;
  }
  if (kind === "tier-change") {
    const change = raw.change;
    if (!isObject(change) || change.chain !== chain || change.vault !== vault) return null;
    if (change.by !== "scorer" && change.by !== "owner") return null;
    if (!isTier(change.from) || !isTier(change.to)) return null;
    return raw as HcsEntry;
  }
  if (kind === "goal") {
    const goal = raw.goal;
    if (!isObject(goal) || goal.chain !== chain || goal.vault !== vault || typeof goal.at !== "string") return null;
    if (!isVaultGoal(goal.goal) || (goal.previous !== null && !isVaultGoal(goal.previous))) return null;
    const baseline = goal.baseline;
    if (!isObject(baseline) || typeof baseline.amount0 !== "string" || typeof baseline.amount1 !== "string")
      return null;
    if (!/^\d+$/.test(baseline.amount0) || !/^\d+$/.test(baseline.amount1)) return null;
    if (typeof baseline.price !== "number" || !Number.isFinite(baseline.price) || typeof baseline.at !== "string")
      return null;
    return raw as HcsEntry;
  }
  if (kind === "reverted") {
    const move = raw.move;
    if (!isObject(move) || move.chain !== chain || move.vault !== vault) return null;
    if (typeof move.meetingId !== "string" || typeof move.txHash !== "string" || typeof move.at !== "string")
      return null;
    if (!isObject(move.from) || !isObject(move.to)) return null;
    return raw as HcsEntry;
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** HashScan page of a topic (testnet). */
export function hashscanTopicUrl(topicId: string): string {
  return `https://hashscan.io/testnet/topic/${topicId}`;
}
