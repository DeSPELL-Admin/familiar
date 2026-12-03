/**
 * What Familiar writes to its Hedera Consensus Service topic (DES-820), and how to read it back.
 *
 * One topic holds both chains' council decisions and every tier change, so anyone can replay the log from the Mirror
 * Node and recompute the scores that raised or lowered a vault's tier. Each entry is one JSON document. HCS takes 1024
 * bytes per message, so a longer document goes out as several chunks (the SDK's own chunking: every chunk carries the
 * first chunk's transaction id, its number and the total) and the reader joins them in order before parsing.
 *
 * The log is public and permanent: no owner chat text, no keys, no RPC URLs. Decisions are the council's public copy
 * (`userMessage` is always null), and tier-change reasons are written by code.
 */
import type { ChainKey } from "./chains.ts";
import type { MeetingRecord } from "./decision.ts";
import { isTier, type Tier } from "./policy.ts";
import type { Hex } from "./snapshot.ts";

/** Tag on every entry. A reader skips entries with any other tag. */
export const HCS_PROTOCOL = "familiar/1";

/** Bytes per HCS message (SDK `CHUNK_SIZE`). */
export const HCS_CHUNK_BYTES = 1024;

/** Most chunks one entry may take (64 KiB). A full meeting record is about 32 chunks. */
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
      kind: "tier-change";
      /** `tier:<chain>:<vault>:<at>`. */
      id: string;
      chain: ChainKey;
      vault: Hex;
      change: TierChange;
    };

export type HcsEntryKind = HcsEntry["kind"];

export function decisionEntry(record: MeetingRecord): HcsEntry {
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
  if (kind === "tier-change") {
    const change = raw.change;
    if (!isObject(change) || change.chain !== chain || change.vault !== vault) return null;
    if (change.by !== "scorer" && change.by !== "owner") return null;
    if (!isTier(change.from) || !isTier(change.to)) return null;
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
