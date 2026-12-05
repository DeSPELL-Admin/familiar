/**
 * The vault's decision log as the screens read it: council meetings and tier changes from the HCS topic (DES-820,
 * served by the server's `GET /hcs/vault`), plus tier changes the owner made in this browser that are not on the topic
 * yet (see tier-port.ts). Pure functions only, so the chat (screen ②) and the track record share one reading.
 */
import {
  type CandidateId,
  CHAINS,
  type ChainKey,
  clampWakeOn,
  type HcsEntry,
  type HoldSummary,
  isOutsideRead,
  isOutsideSignal,
  isTier,
  type MeetingRecord,
  OUTSIDE_CHAINS,
  type OutsideSignal,
  type OutsideSource,
  type ReferenceGuard,
  type RevertedMove,
  referenceGuard,
  type TickRange,
  type Tier,
  type TierChange,
  type TierChangeBy,
  tierPolicy,
  type WakeKind,
  type WakeReason,
  wakeKind,
} from "@familiar/shared";
import { compactUsd, fmt } from "./format.ts";

type DecisionEntry = Extract<HcsEntry, { kind: "decision" }>;
type HoldEntry = Extract<HcsEntry, { kind: "hold" }>;
type TierChangeEntry = Extract<HcsEntry, { kind: "tier-change" }>;
type RevertedEntry = Extract<HcsEntry, { kind: "reverted" }>;

/** One entry as the server's Mirror Node reader returns it (chunks already joined). */
export interface Logged<E extends HcsEntry = HcsEntry> {
  entry: E;
  topicId: string;
  /** The first chunk's transaction id: HashScan opens the entry by it. */
  transactionId: string;
  sequenceNumbers: number[];
  consensusTimestamp: string;
}

export interface VaultLog {
  /** Meetings in full: every move, and holds the server still has the full record of. */
  decisions: Logged<DecisionEntry>[];
  /** Holds known only by their one-message summary on the topic (the server has restarted since the meeting). */
  holds: Logged<HoldEntry>[];
  tierChanges: Logged<TierChangeEntry>[];
  /** Moves a meeting sent that the chain reverted (the executor writes them after the decision). */
  reverted: Logged<RevertedEntry>[];
}

/** One council meeting for the screens: in full, or a hold's summary. */
export type MeetingItem =
  | { kind: "full"; id: string; startedAt: string; decidedAt: string; tier: Tier; logged: Logged<DecisionEntry> }
  | { kind: "held"; id: string; startedAt: string; decidedAt: string; tier: Tier; logged: Logged<HoldEntry> };

/** Every meeting on the log, full and summarized, oldest first. */
export function meetingItems(log: VaultLog | null): MeetingItem[] {
  const full = (log?.decisions ?? []).map(
    (logged): MeetingItem => ({
      kind: "full",
      id: logged.entry.record.id,
      startedAt: logged.entry.record.startedAt,
      decidedAt: logged.entry.record.decision.decidedAt,
      tier: logged.entry.record.decision.tier,
      logged,
    }),
  );
  const held = (log?.holds ?? []).map(
    (logged): MeetingItem => ({
      kind: "held",
      id: logged.entry.id,
      startedAt: logged.entry.hold.startedAt,
      decidedAt: logged.entry.hold.decidedAt,
      tier: logged.entry.hold.tier,
      logged,
    }),
  );
  return [...full, ...held].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/** A tier change the owner made here. Until the tier API (DES-828 · DES-829) exists it lives only in this browser. */
export interface LocalTierChange {
  chain: ChainKey;
  vault: string;
  from: Tier;
  to: Tier;
  /** true when the owner confirmed a raise as a signature. */
  signed: boolean;
  at: string;
}

export function hashscanTxUrl(transactionId: string): string {
  return `https://hashscan.io/testnet/transaction/${transactionId}`;
}

/** "HCS #1–32" for a chunked entry, "HCS #64" for a single message. */
export function hcsLabel(sequenceNumbers: readonly number[]): string {
  if (sequenceNumbers.length === 0) return "HCS";
  const lo = Math.min(...sequenceNumbers);
  const hi = Math.max(...sequenceNumbers);
  return lo === hi ? `HCS #${lo}` : `HCS #${lo}–${hi}`;
}

export const CANDIDATE_LABELS: Record<CandidateId, string> = {
  hold: "Hold",
  spot: "Center on price",
  twap: "Center on 24h TWAP",
  reference: "Center on reference",
};

/** What a wake reason reads as after "Woke on:" when the meeting has no `wakeOn` text (meetings from before it). */
const WAKE_LABELS: Record<WakeReason, string> = {
  "near-edge": "near the range edge",
  "out-of-range": "out of range",
  "market-shift": "market moved",
  "new-vault": "first meeting",
  routine: "scheduled check",
  "user-request": "you asked",
  "signature-result": "your signature came back",
  goal: "goal at risk",
  outside: "outside signal",
};

/**
 * A meeting's "Woke on" chip: the server's `wakeOn` text, or the wake reason's name when there is none, and its color
 * kind (price amber, goal coral, outside sky, chat lilac).
 */
export function wakeChip(wake: WakeReason, wakeOn?: unknown): { kind: WakeKind; text: string } {
  const on = typeof wakeOn === "string" && wakeOn.trim() !== "" ? clampWakeOn(wakeOn) : WAKE_LABELS[wake];
  return { kind: wakeKind(wake), text: `Woke on: ${on}` };
}

/** One line of the "What Lumen saw outside the pool" box. */
export interface OutsideRow {
  key: string;
  name: string;
  value: string;
  /** Where the number came from, small under it. */
  source: string;
  /** Past its alert line: the meeting was more careful for it. */
  alert: boolean;
}

/** "+0.024%", "−1.7%", "0.0%": a signed percent with a real minus sign. */
function signedPct(fraction: number, decimals: number): string {
  const text = (Math.abs(fraction) * 100).toFixed(decimals);
  if (Number(text) === 0) return `${text}%`;
  return `${fraction < 0 ? "−" : "+"}${text}%`;
}

/** "in 5h", "in 40 min", "in 3 days", "out 15 min ago". */
function eventWhen(hours: number): string {
  if (hours < 0) return `out ${Math.max(1, Math.round(-hours * 60))} min ago`;
  if (hours < 1) return `in ${Math.max(1, Math.round(hours * 60))} min`;
  return hours >= 48 ? `in ${Math.round(hours / 24)} days` : `in ${Math.round(hours)}h`;
}

export function outsideRow(s: OutsideSignal): OutsideRow {
  const row = { key: s.id, alert: s.alert };
  switch (s.id) {
    case "funding": {
      const times = s.baseline ? ` · ${(Math.abs(s.value) / Math.abs(s.baseline)).toFixed(1)}× its 7-day average` : "";
      return {
        ...row,
        name: "HBAR perp funding",
        value: `${signedPct(s.value * 8, 3)} / 8h${s.alert ? " · spiking" : ""}`,
        source: `Hyperliquid${times}`,
      };
    }
    case "open-interest":
      return {
        ...row,
        name: "HBAR perp open interest",
        value: `${signedPct(s.value, 0)} in 1h`,
        source: s.baseline === null ? "Hyperliquid" : `Hyperliquid · ${compactUsd(s.baseline)} open`,
      };
    case "spot-gap":
      return {
        ...row,
        name: "Pool vs. Coinbase",
        value: signedPct(s.value, 1),
        source: s.baseline === null ? "Coinbase HBAR-USD" : `Coinbase HBAR-USD · ${fmt(s.baseline, 4)}`,
      };
    case "event":
      return { ...row, name: s.name ?? "Next US release", value: eventWhen(s.value), source: "Economic calendar" };
  }
}

/** A source that did not answer, as a line: the meeting went on without its signals. */
const FAILED_ROWS: Record<OutsideSource, Omit<OutsideRow, "key" | "alert">> = {
  hyperliquid: { name: "HBAR perp market", value: "Not read", source: "Hyperliquid did not answer · left out" },
  coinbase: { name: "Pool vs. Coinbase", value: "Not read", source: "Coinbase did not answer · left out" },
  calendar: { name: "US releases", value: "Not read", source: "Economic calendar · left out" },
};

/**
 * What a full meeting shows of the outside: "off" on a chain that reads none (the Unichain replay), its rows, or null
 * (a meeting from before outside signals, or one whose read the card cannot print).
 */
export function meetingOutside(record: MeetingRecord): { kind: "off" } | { kind: "read"; rows: OutsideRow[] } | null {
  if (!Object.hasOwn(CHAINS, record.chain)) return null;
  if (!OUTSIDE_CHAINS.includes(record.chain)) return { kind: "off" };
  const read: unknown = record.outside;
  if (!isOutsideRead(read)) return null;
  const failed = [...new Set(read.failed)].filter((f): f is OutsideSource => Object.hasOwn(FAILED_ROWS, f));
  const rows = [
    ...firstOfEach(read.signals).map(outsideRow),
    ...failed.map((f) => ({ key: `failed-${f}`, alert: false, ...FAILED_ROWS[f] })),
  ];
  return rows.length > 0 ? { kind: "read", rows } : null;
}

/** The outside signals a hold summary carries (`HoldSummary.outside`), as rows; the ones the card cannot print are left out. */
export function holdOutside(hold: HoldSummary): OutsideRow[] {
  const list: unknown = hold.outside;
  return Array.isArray(list) ? firstOfEach(list.filter(isOutsideSignal)).map(outsideRow) : [];
}

/** One row per signal id (the first), so a repeated id cannot print twice. */
function firstOfEach(signals: readonly OutsideSignal[]): OutsideSignal[] {
  return signals.filter((s, i) => signals.findIndex((o) => o.id === s.id) === i);
}

/**
 * Which way a decision went, for the track record filter: the agents alone, or through the owner's signature. Read
 * from what happened (`outcome`), not from the route the council picked.
 */
export type DecisionKind = "alone" | "signed";

export function decisionKind(record: MeetingRecord): DecisionKind {
  return record.outcome === "signature-requested" || record.outcome === "signature-failed" ? "signed" : "alone";
}

export type PillTone = "mint" | "amber" | "coral" | "lilac" | "grey";

/** The type pill and "Who" of a decision row. No signed outcome exists until the signature flow (DES-829) logs one. */
function decisionLabels(record: MeetingRecord): { pill: [string, PillTone]; who: string } {
  switch (record.outcome) {
    case "signature-requested":
      return { pill: ["Asked you", "amber"], who: "Waiting for your signature" };
    case "signature-failed":
      return { pill: ["Ask failed", "coral"], who: "Asking you failed" };
    case "not-sent":
    case "handoff-unknown":
      return { pill: ["Alone", "mint"], who: "Agents · not sent" };
    default:
      return { pill: ["Alone", "mint"], who: "Agents alone" };
  }
}

/** Price edges of the chosen candidate (`to`) and of the range it left (`hold`). */
export function decisionRanges(record: MeetingRecord): {
  from: [number, number] | null;
  to: [number, number] | null;
} {
  const edges = (id: CandidateId): [number, number] | null => {
    const c = record.candidates.find((x) => x.id === id);
    return c ? [c.priceLower.value, c.priceUpper.value] : null;
  };
  return { from: edges("hold"), to: record.decision.action === "move" ? edges(record.decision.candidate) : null };
}

/** Vault value the meeting worked with (the `vault value` fact), if it read one. */
export function vaultValue(record: MeetingRecord): number | null {
  const fact = record.facts.find((f) => f.label === "vault value");
  return fact ? fact.value : null;
}

/** One-line summary of what a meeting did. */
export function decisionSummary(record: MeetingRecord, fmtRange: (r: [number, number]) => string): string {
  const { to } = decisionRanges(record);
  const target = to ? fmtRange(to) : CANDIDATE_LABELS[record.decision.candidate];
  switch (record.outcome) {
    case "held":
      return "Held the range";
    case "handed-over":
      return `Moved range to ${target}`;
    case "signature-requested":
      return `Asked you to sign · move to ${target}`;
    case "signature-failed":
      return `Signature request failed · move to ${target}`;
    case "not-sent":
    case "handoff-unknown":
      return `Move to ${target} not sent`;
  }
}

/** The tier now: the newest change wins, whether it is on the topic or only local. */
export function currentTier(log: VaultLog | null, local: readonly LocalTierChange[], fallback: Tier): Tier {
  const events = tierEvents(log, local);
  const last = events.at(-1);
  if (last) return last.to;
  return meetingItems(log).at(-1)?.tier ?? fallback;
}

/** A tier change from either source, oldest first. */
export interface TierEvent {
  from: Tier;
  to: Tier;
  by: TierChangeBy;
  /** For the owner: whether the change was signed (raising always is). */
  signed: boolean;
  at: string;
  reason: string | null;
  hcs: { label: string; url: string } | null;
}

export function tierEvents(log: VaultLog | null, local: readonly LocalTierChange[]): TierEvent[] {
  const onTopic = (log?.tierChanges ?? []).map((l) => fromTopic(l.entry.change, l));
  const here = local.map(
    (c): TierEvent => ({
      from: c.from,
      to: c.to,
      by: "owner",
      signed: c.signed,
      at: c.at,
      reason: null,
      hcs: null,
    }),
  );
  return [...onTopic, ...here].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function fromTopic(change: TierChange, logged: Logged): TierEvent {
  return {
    from: change.from,
    to: change.to,
    by: change.by,
    signed: change.by === "owner" && change.to > change.from,
    at: change.at,
    reason: change.reason,
    hcs: { label: hcsLabel(logged.sequenceNumbers), url: hashscanTxUrl(logged.transactionId) },
  };
}

/** "Tier 3 → 2 · by results", "Tier 2 → 3 · you signed", "Tier 2 → 1 · you". */
export function tierEventText(e: Pick<TierEvent, "from" | "to" | "by" | "signed">): string {
  const who = e.by === "scorer" ? "by results" : e.signed ? "you signed" : "you";
  return `Tier ${e.from} → ${e.to} · ${who}`;
}

export type LedgerFilter = "all" | "alone" | "signed" | "tier";

export interface LedgerRow {
  key: string;
  at: string;
  kind: "alone" | "signed" | "tier";
  /** A meeting that kept the range. Still "alone" like in the design: the agents decided it alone, but moved nothing. */
  held: boolean;
  what: string;
  /** Who acted: the agents alone, the owner (signature or tier), or the scorer. */
  by: "agents" | "owner" | "scorer";
  pill: [string, PillTone];
  /** "Who" column text. */
  who: string;
  /** "vs. holding" column. Null until the scorer (DES-828) writes scores. */
  result: string | null;
  /** Why there is no result. */
  unscored: string | null;
  chain: ChainKey;
  hcs: { label: string; url: string } | null;
  meetingId: string | null;
}

export function ledgerRows(
  chain: ChainKey,
  log: VaultLog | null,
  local: readonly LocalTierChange[],
  fmtRange: (r: [number, number]) => string,
): LedgerRow[] {
  const rows: LedgerRow[] = [];
  for (const l of log?.decisions ?? []) {
    const record = l.entry.record;
    const kind = decisionKind(record);
    rows.push({
      key: `d:${record.id}`,
      at: record.decision.decidedAt,
      kind,
      held: record.outcome === "held",
      what: decisionSummary(record, fmtRange),
      by: kind === "signed" ? "owner" : "agents",
      ...decisionLabels(record),
      result: null,
      unscored: record.outcome === "held" ? "Held · not scored" : "Not scored yet",
      chain,
      hcs: { label: hcsLabel(l.sequenceNumbers), url: hashscanTxUrl(l.transactionId) },
      meetingId: record.id,
    });
  }
  for (const l of log?.holds ?? []) {
    rows.push({
      key: `h:${l.entry.id}`,
      at: l.entry.hold.decidedAt,
      kind: "alone",
      held: true,
      what: "Held the range",
      by: "agents",
      pill: ["Alone", "mint"],
      who: "Agents alone",
      result: null,
      unscored: "Held · not scored",
      chain,
      hcs: { label: hcsLabel(l.sequenceNumbers), url: hashscanTxUrl(l.transactionId) },
      meetingId: l.entry.id,
    });
  }
  tierEvents(log, local).forEach((e, i) => {
    rows.push({
      key: `t:${e.at}:${i}`,
      at: e.at,
      kind: "tier",
      held: false,
      what: tierEventText(e),
      by: e.by === "scorer" ? "scorer" : "owner",
      pill: ["Tier change", "lilac"],
      who: e.by === "scorer" ? "Scorer" : e.signed ? "You signed" : "You",
      result: null,
      unscored: null,
      chain,
      hcs: e.hcs,
      meetingId: null,
    });
  });
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * The ledger's top counts: every meeting with the holds among them, and the moves, alone or via a signature. A hold
 * moved nothing, so it is counted with the meetings only.
 */
export function ledgerCounts(rows: readonly LedgerRow[]): {
  meetings: number;
  held: number;
  alone: number;
  signed: number;
} {
  const meetings = rows.filter((r) => r.kind !== "tier");
  return {
    meetings: meetings.length,
    held: meetings.filter((r) => r.held).length,
    alone: meetings.filter((r) => r.kind === "alone" && !r.held).length,
    signed: meetings.filter((r) => r.kind === "signed").length,
  };
}

export function filterRows(rows: readonly LedgerRow[], filter: LedgerFilter): LedgerRow[] {
  return filter === "all" ? [...rows] : rows.filter((r) => r.kind === filter);
}

/**
 * ISO time for something said or changed now, `offset` ms apart so a user line sorts before the change it caused.
 * The demo log runs on the mainnet replay clock, which can be ahead of this one: anything new lands after the newest
 * logged entry so the chat stays in order and the newest tier change wins.
 */
export function stampAfter(floorMs: number, now: number, offset = 0): string {
  return new Date(Math.max(now, floorMs + 1000) + offset).toISOString();
}

export type TierMove = "lower" | "raise" | "same";

/** Lowering is instant; raising needs the owner's signature (plan: "the owner can change the tier at any time"). */
export function tierMove(from: Tier, to: Tier): TierMove {
  return to < from ? "lower" : to > from ? "raise" : "same";
}

/**
 * Reads a tier request typed in the chat: "tier 0", "drop to tier 1", "raise to tier 3 please", "단계 0으로",
 * "2단계로 올려 줘". Only a command counts: a question ("what does tier 3 allow?") or a longer sentence that only
 * mentions a tier is left to the council. Returns the tier asked for, or null.
 */
export function parseTierCommand(text: string): Tier | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (t.includes("?")) return null;
  const en =
    /^(?:(?:please )?(?:drop|lower|raise|set|go|move|change|switch|put)(?: (?:it|me|us|the tier))?(?: back)?(?: (?:to|down to|up to))? )?tier ?([0-3])(?: please)?[.!]?$/.exec(
      t,
    );
  const ko =
    /^(?:단계 ?([0-3])|(?<![0-9])([0-3]) ?단계)(?:로|으로)?(?: ?(?:바꿔|내려|올려|해)(?: ?줘| ?주세요)?)?[.!]?$/.exec(
      t,
    );
  const digit = en?.[1] ?? ko?.[1] ?? ko?.[2];
  return digit === undefined ? null : (Number(digit) as Tier);
}

/** "Alone, per move" for a tier: a dollar amount when the vault value is known, else the share. */
export function aloneLimit(tier: Tier, value: number | null): string {
  const share = tierPolicy(tier).share;
  if (share === 0) return "You sign every move";
  if (value === null) return `up to ${Math.round(share * 100)}% of the vault`;
  return `up to $${Math.round(value * share).toLocaleString("en-US")}`;
}

// Checks on what the server sends back. An entry the screens cannot read is skipped instead of breaking the page:
// old demo entries, or ones written by a newer format, can sit on the same topic.

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const isNum = (x: unknown): boolean => isObj(x) && typeof x.value === "number";
const isNumOrNull = (x: unknown): boolean => x === null || x === undefined || isNum(x);
const AGENTS = new Set(["lumen", "nyx", "kit"]);
const isCitation = (x: unknown): boolean => isObj(x) && typeof x.tool === "string";
const isStatement = (x: unknown): boolean =>
  isObj(x) &&
  typeof x.agent === "string" &&
  AGENTS.has(x.agent) &&
  typeof x.text === "string" &&
  Array.isArray(x.citations) &&
  x.citations.every(isCitation);
const isGate = (x: unknown): boolean =>
  isObj(x) && typeof x.id === "string" && typeof x.reason === "string" && typeof x.passed === "boolean";
const isFact = (x: unknown): boolean => isObj(x) && typeof x.label === "string" && typeof x.value === "number";
/** Every number the score card prints. */
const CANDIDATE_NUMBERS = ["priceLower", "priceUpper", "expectedFees", "expectedLvr", "moveCost", "score"] as const;
const isCandidate = (x: unknown): boolean =>
  isObj(x) &&
  typeof x.id === "string" &&
  x.id in CANDIDATE_LABELS &&
  CANDIDATE_NUMBERS.every((k) => isNum(x[k])) &&
  // gainOverHold and threshold are read for the chosen move only; hold can leave them out.
  (x.id === "hold" || (isNum(x.gainOverHold) && isNum(x.threshold)));
const OUTCOMES = new Set([
  "held",
  "handed-over",
  "handoff-unknown",
  "not-sent",
  "signature-requested",
  "signature-failed",
]);

function isMeetingRecord(r: unknown): r is MeetingRecord {
  if (!isObj(r) || typeof r.id !== "string" || !isTime(r.startedAt)) return false;
  if (typeof r.wake !== "string" || !Object.hasOwn(WAKE_LABELS, r.wake)) return false;
  if (typeof r.outcome !== "string" || !OUTCOMES.has(r.outcome)) return false;
  if (!Array.isArray(r.statements) || !r.statements.every(isStatement)) return false;
  if (!isObj(r.analysis) || !isStatement(r.analysis.statement)) return false;
  if (!isObj(r.nyx) || typeof r.nyx.verdict !== "string" || !Array.isArray(r.nyx.gates) || !r.nyx.gates.every(isGate)) {
    return false;
  }
  if (!Array.isArray(r.candidates) || !r.candidates.every(isCandidate)) return false;
  if (!Array.isArray(r.facts) || !r.facts.every(isFact)) return false;
  const d = r.decision;
  return (
    isObj(d) &&
    isTier(d.tier) &&
    isTier(d.preset) &&
    typeof d.route === "string" &&
    typeof d.action === "string" &&
    typeof d.candidate === "string" &&
    d.candidate in CANDIDATE_LABELS &&
    isTime(d.decidedAt) &&
    isObj(d.reasons) &&
    typeof d.reasons.kit === "string" &&
    Array.isArray(d.blocks) &&
    d.blocks.every(isGate) &&
    isObj(d.numbers) &&
    isNumOrNull(d.numbers.moveAmount) &&
    isNumOrNull(d.numbers.limit)
  );
}

function isLoggedShell(x: unknown): x is Obj & { entry: Obj } {
  return (
    isObj(x) &&
    isObj(x.entry) &&
    typeof x.transactionId === "string" &&
    Array.isArray(x.sequenceNumbers) &&
    x.sequenceNumbers.every((n) => typeof n === "number")
  );
}

function isDecisionLogged(x: unknown): x is Logged<DecisionEntry> {
  return isLoggedShell(x) && x.entry.kind === "decision" && isMeetingRecord(x.entry.record);
}

function isTierChangeLogged(x: unknown): x is Logged<TierChangeEntry> {
  if (!isLoggedShell(x) || x.entry.kind !== "tier-change") return false;
  const c = x.entry.change;
  return (
    isObj(c) &&
    isTier(c.from) &&
    isTier(c.to) &&
    (c.by === "scorer" || c.by === "owner") &&
    isTime(c.at) &&
    (c.reason === null || typeof c.reason === "string")
  );
}

const isTicks = (x: unknown): boolean => isObj(x) && Number.isInteger(x.tickLower) && Number.isInteger(x.tickUpper);

function isHoldLogged(x: unknown): x is Logged<HoldEntry> {
  if (!isLoggedShell(x) || x.entry.kind !== "hold" || typeof x.entry.id !== "string") return false;
  const h = x.entry.hold;
  return (
    isObj(h) &&
    typeof h.wake === "string" &&
    Object.hasOwn(WAKE_LABELS, h.wake) &&
    isTime(h.startedAt) &&
    isTime(h.decidedAt) &&
    isTier(h.tier) &&
    isTier(h.preset) &&
    isTicks(h.range) &&
    (h.nyx === "pass" || h.nyx === "oppose") &&
    Array.isArray(h.blocks) &&
    h.blocks.every((b) => typeof b === "string") &&
    typeof h.why === "string"
  );
}

const REFERENCE_SOURCES = new Set<string>(Object.values(CHAINS).map((c) => c.referencePrice));
const isFiniteNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** A price check the card can print, or null. */
function readGuard(x: unknown): ReferenceGuard | null {
  if (!isObj(x) || typeof x.source !== "string" || !REFERENCE_SOURCES.has(x.source)) return null;
  if (![x.pool, x.reference, x.deviation, x.limit].every(isFiniteNumber) || typeof x.passed !== "boolean") return null;
  return x as unknown as ReferenceGuard;
}

/** A full meeting's reference price check (Nyx's `reference-deviation` gate), or null when it has none to print. */
export function meetingGuard(record: MeetingRecord): ReferenceGuard | null {
  const gate = record.nyx.gates.find((g) => g.id === "reference-deviation");
  // The log check reads a gate's id, reason and result only: the fact ids are checked here.
  if (!gate || !Array.isArray(gate.facts)) return null;
  return readGuard(referenceGuard(record));
}

/**
 * The price check a hold summary carries when it failed (`HoldSummary.reference`), or null: none, or one the card
 * cannot print (the summary itself still shows).
 */
export function holdGuard(hold: HoldSummary): ReferenceGuard | null {
  return readGuard(hold.reference);
}

/**
 * Why the executor did not take a move the council decided: Kit's failed `execute_move` error on the record, or null.
 * The log check does not read the tool calls, so a missing list or an odd call is skipped here.
 */
export function notSentReason(record: MeetingRecord): string | null {
  if (record.outcome !== "not-sent") return null;
  const calls: unknown = record.toolCalls;
  if (!Array.isArray(calls)) return null;
  const call = calls.find((c: unknown) => isObj(c) && c.tool === "execute_move" && c.ok === false);
  return isObj(call) && typeof call.error === "string" && call.error ? call.error : null;
}

const REVERT_ORIGINS = new Set(["hook", "vault", "pool-manager", "unknown"]);
const isHash = (x: unknown): boolean => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);

function isRevertedLogged(x: unknown): x is Logged<RevertedEntry> {
  if (!isLoggedShell(x) || x.entry.kind !== "reverted" || typeof x.entry.id !== "string") return false;
  const m = x.entry.move;
  const r = isObj(m) ? m.revert : undefined;
  return (
    isObj(m) &&
    typeof m.meetingId === "string" &&
    typeof m.chain === "string" &&
    m.chain in CHAINS &&
    (m.via === "alone" || m.via === "signature") &&
    isTicks(m.from) &&
    isTicks(m.to) &&
    isHash(m.txHash) &&
    typeof m.fee === "string" &&
    /^[0-9]+$/.test(m.fee) &&
    isTime(m.at) &&
    (r === null ||
      (isObj(r) &&
        typeof r.error === "string" &&
        typeof r.origin === "string" &&
        REVERT_ORIGINS.has(r.origin) &&
        typeof r.reason === "string"))
  );
}

/** The meeting's move the chain reverted (the latest, if it was sent more than once), or null. */
export function revertedFor(log: VaultLog | null, meetingId: string): Logged<RevertedEntry> | null {
  const mine = (log?.reverted ?? []).filter((l) => l.entry.move.meetingId === meetingId);
  return mine.reduce<Logged<RevertedEntry> | null>(
    (last, l) => (last && Date.parse(last.entry.move.at) >= Date.parse(l.entry.move.at) ? last : l),
    null,
  );
}

/**
 * The ranges on a reverted move's card: the one it tried and the one the vault kept. A range the meeting scored prints
 * the meeting's own prices (as its From and To do); another (a move shrunk to fit) is read from its ticks.
 */
export function revertedRanges(
  record: MeetingRecord,
  move: RevertedMove,
  atTicks: (ticks: TickRange) => [number, number],
): { tried: [number, number]; kept: [number, number] } {
  const prices = (t: TickRange): [number, number] => {
    const c = record.candidates.find(
      (x) => isObj(x.range) && x.range.tickLower === t.tickLower && x.range.tickUpper === t.tickUpper,
    );
    return c ? [c.priceLower.value, c.priceUpper.value] : atTicks(t);
  };
  return { tried: prices(move.to), kept: prices(move.from) };
}

/** Errors that mean the price moved while the move was landing: the design calls these "Reverted", and Kit explains. */
const PRICE_MOVED = new Set(["SlippageExceeded", "PriceOutsideWindow", "PriceLimitAlreadyExceeded"]);

/** Who stopped the move: an on-chain check (the hook, or the vault's own), or the price and the pool (`null`). */
function stoppedBy(move: RevertedMove): "hook" | "vault" | null {
  const r = move.revert;
  if (r?.origin === "hook") return "hook";
  if (r?.origin === "vault" && !PRICE_MOVED.has(r.error)) return "vault";
  return null;
}

/** The failure card's pill: who stopped the move, as the design's exception card names it. */
export function revertLabel(move: RevertedMove): string {
  const by = stoppedBy(move);
  return by === "hook" ? "Blocked by vault hook" : by === "vault" ? "Blocked by the vault" : "Reverted";
}

/**
 * Why the move reverted, without the decoder's "who" prefix (the card's pill says who): "Hook blocked the move
 * (beforeRemoveLiquidity): At Tier 0 every move needs the owner's signature" reads "At Tier 0 every move needs the
 * owner's signature". Null when the chain gave no reason.
 */
export function revertWhy(move: RevertedMove): string | null {
  const reason = move.revert?.reason.trim();
  if (!reason) return null;
  const m =
    /^(?:Hook blocked the move|Vault blocked the move|Pool manager rejected the move|The move reverted)(?: \([^)]*\))?: (.+)$/.exec(
      reason,
    );
  return m?.[1] ?? reason;
}

/** "0.000111 ETH": the network fee a reverted move spent, in the chain's coin (the fee is in its smallest unit). */
export function feeText(chain: ChainKey, fee: string): string {
  const coin = Number(BigInt(fee)) / 1e18;
  // Three significant digits below 1, written out (an L2 fee of 3e-7 ETH reads 0.0000003, not "3e-7").
  const places = coin >= 1 ? 4 : coin > 0 ? Math.min(18, 2 - Math.floor(Math.log10(coin))) : 0;
  const text = coin.toFixed(places).replace(/\.?0+$/, "") || "0";
  return `${text} ${CHAINS[chain].nativeSymbol}`;
}

/**
 * The line after the failure card: Nyx when an on-chain check (the hook or the vault) stopped the move, Kit when the
 * price moved past the move's limits or the pool or the chain refused it. The reason is the decoded revert's, word for word.
 */
export function revertLine(move: RevertedMove): { agent: "nyx" | "kit"; text: string } {
  const why = revertWhy(move);
  const by = stoppedBy(move);
  if (!why) return { agent: "kit", text: "It didn’t go through, and the chain did not say why." };
  // Mid-sentence after the colon: "At Tier 0…" reads "at Tier 0…"; a name like "ETH" or "OverTierLimit" stays.
  const said = /^[A-Z][a-z]/.test(why) && !/^[A-Z][a-z]+[A-Z]/.test(why) ? why[0]?.toLowerCase() + why.slice(1) : why;
  const text = `${said}${/[.!?]$/.test(why) ? "" : "."}`;
  if (by === "hook") return { agent: "nyx", text: `The vault hook stopped it on chain: ${text}` };
  if (by === "vault") return { agent: "nyx", text: `The vault refused it on chain: ${text}` };
  return { agent: "kit", text: `It didn’t go through: ${text}` };
}

export const REVERTED_AFTER = "Nothing changed: same range, same funds. Only the network fee was spent.";

/** The server's `/hcs/vault` answer as a log, keeping only entries the screens can read. Null when it is not a log. */
export function readVaultLog(body: unknown): { log: VaultLog; skipped: number } | null {
  if (!isObj(body) || !Array.isArray(body.decisions) || !Array.isArray(body.tierChanges)) return null;
  const decisions = body.decisions.filter(isDecisionLogged);
  const tierChanges = body.tierChanges.filter(isTierChangeLogged);
  // A server from before hold summaries sends no `holds`. One served in full is already among the decisions.
  const rawHolds: unknown[] = Array.isArray(body.holds) ? body.holds : [];
  const full = new Set(decisions.map((d) => d.entry.record.id));
  const readable = rawHolds.filter(isHoldLogged);
  const holds = readable.filter((h) => !full.has(h.entry.id));
  // Nor `reverted`, from before the executor wrote them.
  const rawReverted: unknown[] = Array.isArray(body.reverted) ? body.reverted : [];
  const reverted = rawReverted.filter(isRevertedLogged);
  const skipped =
    body.decisions.length +
    body.tierChanges.length +
    rawHolds.length +
    rawReverted.length -
    decisions.length -
    tierChanges.length -
    readable.length -
    reverted.length;
  return { log: { decisions, holds, tierChanges, reverted }, skipped };
}
