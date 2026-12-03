/**
 * The vault's decision log as the screens read it: council meetings and tier changes from the HCS topic (DES-820,
 * served by the server's `GET /hcs/vault`), plus tier changes the owner made in this browser that are not on the topic
 * yet (see tier-port.ts). Pure functions only, so the chat (screen ②) and the track record share one reading.
 */
import {
  type CandidateId,
  type ChainKey,
  type HcsEntry,
  type MeetingRecord,
  type Tier,
  type TierChange,
  type TierChangeBy,
  tierPolicy,
  type WakeReason,
} from "@familiar/shared";

type DecisionEntry = Extract<HcsEntry, { kind: "decision" }>;
type TierChangeEntry = Extract<HcsEntry, { kind: "tier-change" }>;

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
  decisions: Logged<DecisionEntry>[];
  tierChanges: Logged<TierChangeEntry>[];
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

const WAKE_LABELS: Record<WakeReason, string> = {
  "near-edge": "Woke: near the range edge",
  "out-of-range": "Woke: out of range",
  "market-shift": "Woke: market moved",
  routine: "Scheduled check",
  "user-request": "You asked",
  "signature-result": "Your signature came back",
};

export function wakeLabel(wake: WakeReason): string {
  return WAKE_LABELS[wake];
}

/** Which way a decision went, for the chat card and the track record filter. */
export type DecisionKind = "alone" | "signed";

export function decisionKind(record: MeetingRecord): DecisionKind {
  return record.decision.route === "signature" ? "signed" : "alone";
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
  const lastDecision = log?.decisions.at(-1);
  return lastDecision ? lastDecision.entry.record.decision.tier : fallback;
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
  what: string;
  /** Who acted: the agents alone, the owner (signature or tier), or the scorer. */
  by: "agents" | "owner" | "scorer";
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
      what: decisionSummary(record, fmtRange),
      by: kind === "signed" ? "owner" : "agents",
      result: null,
      unscored: record.outcome === "held" ? "Held · not scored" : "Not scored yet",
      chain,
      hcs: { label: hcsLabel(l.sequenceNumbers), url: hashscanTxUrl(l.transactionId) },
      meetingId: record.id,
    });
  }
  tierEvents(log, local).forEach((e, i) => {
    rows.push({
      key: `t:${e.at}:${i}`,
      at: e.at,
      kind: "tier",
      what: tierEventText(e),
      by: e.by === "scorer" ? "scorer" : "owner",
      result: null,
      unscored: null,
      chain,
      hcs: e.hcs,
      meetingId: null,
    });
  });
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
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
 * Reads a tier request typed in the chat: "tier 0", "drop to tier 1", "raise to tier 3", "단계 0으로".
 * Returns the tier asked for, or null when the text is not about the tier.
 */
export function parseTierCommand(text: string): Tier | null {
  const t = text.trim().toLowerCase();
  const m = /\btier\s*([0-3])\b/.exec(t) ?? /단계\s*([0-3])/.exec(t) ?? /([0-3])\s*단계/.exec(t);
  if (!m?.[1]) return null;
  return Number(m[1]) as Tier;
}

/** "Alone, per move" for a tier: a dollar amount when the vault value is known, else the share. */
export function aloneLimit(tier: Tier, value: number | null): string {
  const share = tierPolicy(tier).share;
  if (share === 0) return "You sign every move";
  if (value === null) return `up to ${Math.round(share * 100)}% of the vault`;
  return `up to $${Math.round(value * share).toLocaleString("en-US")}`;
}
