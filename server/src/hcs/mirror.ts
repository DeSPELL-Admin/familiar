/**
 * Reads the HCS topic back from the Mirror Node and joins chunked entries (DES-820). The scorer (T10) and the
 * scorecard read decisions and tier changes from here, so the score anyone can recompute from the public topic is the
 * score the server uses.
 *
 * Mirror Node returns every chunk as its own message with `chunk_info` (first transaction id, number, total). Chunks of
 * one entry share the first transaction id; they are joined in number order once all of them have arrived. A chunk set
 * still missing a part stays pending (the rest may land on the next read) until the topic has moved
 * `PENDING_WINDOW` messages past its first chunk; then it is dropped as a write that will not finish.
 *
 * A joined entry is plain JSON, or a move's compressed record behind its header line (`codec.ts`); both read back as
 * the same `HcsEntry`.
 */
import {
  type ChainKey,
  type DecisionEntry,
  type GoalRecord,
  type HcsEntry,
  type HoldEntry,
  isOutsideSignal,
  outsideSignalKey,
  type RevertedEntry,
  type TierChange,
  type TierChangeEntry,
  type WakeReason,
} from "@familiar/shared";
import { decodeFromTopic } from "./codec.ts";

export type { DecisionEntry, HoldEntry, TierChangeEntry };

/** One message as `GET /api/v1/topics/{id}/messages` returns it. */
export interface MirrorTopicMessage {
  consensus_timestamp: string;
  /** Base64. */
  message: string;
  payer_account_id: string;
  sequence_number: number;
  chunk_info?: {
    initial_transaction_id: {
      account_id: string;
      nonce?: number;
      scheduled?: boolean;
      transaction_valid_start: string;
    };
    number: number;
    total: number;
  } | null;
}

/** A joined entry with where it sits on the topic. */
export interface LoggedEntry<E extends HcsEntry = HcsEntry> {
  entry: E;
  topicId: string;
  /** `0.0.123@1796318652.911028104`, the first chunk's transaction id (as on HashScan). */
  transactionId: string;
  /** Every chunk's sequence number, in chunk order. */
  sequenceNumbers: number[];
  /** Consensus time of the last chunk: when the entry became complete. */
  consensusTimestamp: string;
  payer: string;
  /** Bytes of the joined message as written (compressed for a move). */
  bytes: number;
}

/**
 * What a vault's scorecard is built from: its decisions and tier changes on the topic, oldest first. `holds` are the
 * one-message summaries of meetings that kept the range (never scored); `reverted` are sent moves the chain reverted.
 */
export interface VaultLog {
  decisions: LoggedEntry<DecisionEntry>[];
  holds: LoggedEntry<HoldEntry>[];
  tierChanges: LoggedEntry<TierChangeEntry>[];
  reverted: LoggedEntry<RevertedEntry>[];
}

/**
 * A decision as `GET /hcs/vault` serves it. `onTopic: "hold summary"` marks a hold: the topic has its one-message
 * summary at this place, and `entry` is the full public copy the server that ran the meeting still keeps.
 */
export type ServedDecision = LoggedEntry<DecisionEntry> & { onTopic?: "hold summary" };

export interface ServedVaultLog extends VaultLog {
  decisions: ServedDecision[];
}

/**
 * The vault's log for the screens: holds whose full record the server still keeps (it ran the meeting and has not
 * restarted since) are served as decisions, so the meeting screen shows them in full; the rest stay summaries in
 * `holds`, which the screens show as short rows. Decisions are in topic order.
 */
export function servedVaultLog(log: VaultLog, heldRecord: (meetingId: string) => DecisionEntry | null): ServedVaultLog {
  const held: ServedDecision[] = [];
  const summaries: LoggedEntry<HoldEntry>[] = [];
  for (const h of log.holds) {
    const full = heldRecord(h.entry.id);
    if (full) held.push({ ...h, entry: full, onTopic: "hold summary" });
    else summaries.push(h);
  }
  const first = (e: LoggedEntry) => Math.min(...e.sequenceNumbers);
  return { ...log, decisions: [...log.decisions, ...held].sort((a, b) => first(a) - first(b)), holds: summaries };
}

export interface LastMeetingOnTopic {
  at: number;
  wake: WakeReason;
  /**
   * The extra wake signals it had in hand, when there were any: the ones on when it was called
   * (`MeetingRecord.signals`) and the outside signals Lumen read as alerting in it. A meeting the owner asked for
   * records no wake signals, but the council still saw those alerts.
   */
  signals?: string[];
}

/**
 * The vault's newest meeting on the topic, a decision or a hold summary: when it started, what woke it and the extra
 * signals it had in hand.
 */
export function lastMeetingOn(log: VaultLog): LastMeetingOnTopic | null {
  let last: LastMeetingOnTopic | null = null;
  const see = (startedAt: string, wake: WakeReason, signals: unknown, outside: unknown) => {
    const at = Date.parse(startedAt);
    if (Number.isNaN(at) || (last && at <= last.at)) return;
    const ids = new Set(Array.isArray(signals) ? signals.filter((s): s is string => typeof s === "string") : []);
    if (Array.isArray(outside)) {
      for (const s of outside) if (isOutsideSignal(s) && s.alert) ids.add(outsideSignalKey(s.id));
    }
    last = { at, wake, ...(ids.size ? { signals: [...ids] } : {}) };
  };
  for (const d of log.decisions) {
    const { record } = d.entry;
    see(record.startedAt, record.wake, record.signals, record.outside?.signals);
  }
  for (const h of log.holds) see(h.entry.hold.startedAt, h.entry.hold.wake, h.entry.hold.signals, h.entry.hold.outside);
  return last;
}

export interface TopicReaderOptions {
  /** Mirror Node base URL, e.g. https://testnet.mirrornode.hedera.com. */
  mirrorUrl: string;
  topicId: string;
  /**
   * Only entries every chunk of which this account paid for count (our operator). The topic's submit key already
   * limits writers; this also keeps a reader pointed at the wrong topic from trusting someone else's entries.
   */
  payer: string;
  fetch?: typeof fetch;
  /** Pages per read (100 messages each). Default 50. */
  maxPages?: number;
}

export interface TopicReaderStatus {
  topicId: string;
  /** Highest sequence number read. */
  lastSequence: number;
  entries: number;
  /** Chunks waiting for the rest of their entry. */
  pendingChunks: number;
  /** Messages or entries left out: another payer, not a Familiar entry, inconsistent chunks, or a repeated id. */
  skipped: { payer: number; unreadable: number; chunks: number; duplicate: number };
  /** A read has reached the end of the topic. */
  caughtUp: boolean;
}

type Chunk = MirrorTopicMessage & { bytes: Uint8Array };

/** How many messages past its first chunk an incomplete chunk set may wait for the rest. */
export const PENDING_WINDOW = 1000;

/** A read that failed part way. `entries` are the ones completed before the failure (already in `entries()`). */
export class MirrorReadError extends Error {
  readonly entries: LoggedEntry[];
  constructor(message: string, entries: LoggedEntry[]) {
    super(message);
    this.name = "MirrorReadError";
    this.entries = entries;
  }
}

export class MirrorTopicReader {
  readonly topicId: string;
  readonly #o: TopicReaderOptions;
  readonly #fetch: typeof fetch;
  #lastSequence = 0;
  readonly #pending = new Map<string, Chunk[]>();
  readonly #entries: LoggedEntry[] = [];
  readonly #ids = new Set<string>();
  readonly #skipped = { payer: 0, unreadable: 0, chunks: 0, duplicate: 0 };
  #caughtUp = false;

  constructor(options: TopicReaderOptions) {
    this.#o = options;
    this.topicId = options.topicId;
    this.#fetch = options.fetch ?? fetch;
  }

  /** True once a read has reached the end of the topic: what is on the topic so far is all in `entries()`. */
  get caughtUp(): boolean {
    return this.#caughtUp;
  }

  /**
   * Reads messages after the last one read, up to `maxPages` pages, and returns the entries this read completed. A
   * failed page throws `MirrorReadError` carrying the entries completed before it.
   */
  async poll(): Promise<LoggedEntry[]> {
    const base = this.#o.mirrorUrl.replace(/\/+$/, "");
    // `gte:` with the next number: the Mirror Node answers 400 to `sequencenumber=gt:0`.
    let path: string | null =
      `/api/v1/topics/${this.topicId}/messages?sequencenumber=gte:${this.#lastSequence + 1}&order=asc&limit=100`;
    const done: LoggedEntry[] = [];
    try {
      for (let page = 0; path && page < (this.#o.maxPages ?? 50); page++) {
        const res = await this.#fetch(`${base}${path}`, { headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(`mirror node ${res.status} for topic ${this.topicId} messages`);
        const body = (await res.json()) as { messages?: MirrorTopicMessage[]; links?: { next?: string | null } };
        for (const message of body.messages ?? []) {
          if (message.sequence_number <= this.#lastSequence) continue;
          this.#lastSequence = message.sequence_number;
          const entry = this.#add(message);
          if (entry) done.push(entry);
        }
        path = body.links?.next ?? null;
      }
      if (path === null) this.#caughtUp = true;
    } catch (error) {
      throw new MirrorReadError(error instanceof Error ? error.message : String(error), done);
    } finally {
      this.#dropStale();
    }
    return done;
  }

  /** Polls until a read brings nothing new: the whole topic, however many pages `poll()` stops at. */
  async catchUp(): Promise<LoggedEntry[]> {
    const done: LoggedEntry[] = [];
    for (;;) {
      const before = this.#lastSequence;
      done.push(...(await this.poll()));
      if (this.#lastSequence === before) return done;
    }
  }

  /** Every entry read so far, in topic order. */
  entries(): readonly LoggedEntry[] {
    return this.#entries;
  }

  /** A vault's decisions and tier changes: the data its scorecard is computed from. */
  vault(chain: ChainKey, vault: string): VaultLog {
    const address = vault.toLowerCase();
    const mine = this.#entries.filter((e) => e.entry.chain === chain && e.entry.vault.toLowerCase() === address);
    return {
      decisions: mine.filter((e): e is LoggedEntry<DecisionEntry> => e.entry.kind === "decision"),
      holds: mine.filter((e): e is LoggedEntry<HoldEntry> => e.entry.kind === "hold"),
      tierChanges: mine.filter((e): e is LoggedEntry<TierChangeEntry> => e.entry.kind === "tier-change"),
      reverted: mine.filter((e): e is LoggedEntry<RevertedEntry> => e.entry.kind === "reverted"),
    };
  }

  /** A vault's last goal on the topic (DES-932), or null. Entries are in topic order, so the last one is the newest. */
  lastGoal(chain: ChainKey, vault: string): GoalRecord | null {
    const address = vault.toLowerCase();
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const e = this.#entries[i]?.entry;
      if (e?.kind === "goal" && e.chain === chain && e.vault.toLowerCase() === address) return e.goal;
    }
    return null;
  }

  /** The latest tier change of a vault, or null. */
  lastTierChange(chain: ChainKey, vault: string): TierChange | null {
    return this.vault(chain, vault).tierChanges.at(-1)?.entry.change ?? null;
  }

  status(): TopicReaderStatus {
    let pendingChunks = 0;
    for (const chunks of this.#pending.values()) pendingChunks += chunks.length;
    return {
      topicId: this.topicId,
      lastSequence: this.#lastSequence,
      entries: this.#entries.length,
      pendingChunks,
      skipped: { ...this.#skipped },
      caughtUp: this.#caughtUp,
    };
  }

  /** Drops chunk sets whose first chunk is more than `PENDING_WINDOW` messages behind: a write that will not finish. */
  #dropStale(): void {
    for (const [key, chunks] of this.#pending) {
      const first = Math.min(...chunks.map((c) => c.sequence_number));
      if (this.#lastSequence - first <= PENDING_WINDOW) continue;
      this.#skipped.chunks += chunks.length;
      this.#pending.delete(key);
    }
  }

  #add(message: MirrorTopicMessage): LoggedEntry | null {
    if (message.payer_account_id !== this.#o.payer) {
      this.#skipped.payer++;
      return null;
    }
    const chunk: Chunk = { ...message, bytes: new Uint8Array(Buffer.from(message.message, "base64")) };
    const info = message.chunk_info;
    if (!info || info.total === 1) return this.#finish([chunk]);
    const id = info.initial_transaction_id;
    const key = `${id.account_id}@${id.transaction_valid_start}#${id.nonce ?? 0}${id.scheduled ? "s" : ""}`;
    const chunks = this.#pending.get(key) ?? [];
    const clash = chunks.find((c) => c.chunk_info?.number === info.number || c.chunk_info?.total !== info.total);
    if (clash || info.number < 1 || info.number > info.total) {
      // A repeated chunk number or a different total under one first transaction id: not a set we can trust.
      this.#skipped.chunks += chunks.length + 1;
      this.#pending.delete(key);
      return null;
    }
    chunks.push(chunk);
    if (chunks.length < info.total) {
      this.#pending.set(key, chunks);
      return null;
    }
    this.#pending.delete(key);
    return this.#finish(chunks.sort((a, b) => (a.chunk_info?.number ?? 0) - (b.chunk_info?.number ?? 0)));
  }

  #finish(chunks: Chunk[]): LoggedEntry | null {
    const joined = Buffer.concat(chunks.map((c) => c.bytes));
    const entry = decodeFromTopic(joined);
    if (!entry) {
      this.#skipped.unreadable++;
      return null;
    }
    // A retried write can land the same entry twice; the first complete copy counts.
    const dedupe = `${entry.kind}:${entry.id}`;
    if (this.#ids.has(dedupe)) {
      this.#skipped.duplicate++;
      return null;
    }
    this.#ids.add(dedupe);
    const first = chunks[0] as Chunk;
    const last = chunks.at(-1) as Chunk;
    const initial = first.chunk_info?.initial_transaction_id;
    const logged: LoggedEntry = {
      entry,
      topicId: this.topicId,
      transactionId: initial
        ? `${initial.account_id}@${initial.transaction_valid_start}`
        : `${first.payer_account_id}@${first.consensus_timestamp}`,
      sequenceNumbers: chunks.map((c) => c.sequence_number),
      consensusTimestamp: last.consensus_timestamp,
      payer: first.payer_account_id,
      bytes: joined.length,
    };
    this.#entries.push(logged);
    return logged;
  }
}
