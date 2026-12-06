/**
 * Writes council decisions, tier changes and reverted moves to the HCS topic (DES-820). One entry is one JSON document
 * (`@familiar/shared` `HcsEntry`); over 1024 bytes it goes out as several HCS chunks that share the first chunk's
 * transaction id, and the Mirror Node reader (`mirror.ts`) joins them again.
 *
 * A move's full record goes compressed behind a readable header line (`codec.ts`); a hold goes as a one-message
 * summary, and this log keeps the hold's full public copy in memory so `GET /hcs/vault` can still show it (DES-828).
 */
import {
  chunkCount,
  type DecisionEntry,
  decisionEntry,
  type GoalRecord,
  goalEntry,
  HCS_MAX_CHUNKS,
  type HcsEntry,
  holdEntry,
  type MeetingRecord,
  type RevertedMove,
  revertedEntry,
  type TierChange,
  tierChangeEntry,
} from "@familiar/shared";
import { encodeForTopic } from "./codec.ts";

/** What a submitted entry came to: the transaction id of its first chunk and each chunk's sequence number. */
export interface Submitted {
  /** `0.0.123@1796318652.911028104`: the first chunk's id, shared by every chunk as `initialTransactionID`. */
  transactionId: string;
  sequenceNumbers: number[];
}

/** Puts one message on the topic, as many chunks as it needs. Resolves once every chunk reached consensus. */
export interface TopicSubmitter {
  submit(topicId: string, message: Uint8Array, maxChunks: number): Promise<Submitted>;
}

export interface HcsLogOptions {
  topicId: string;
  submitter: TopicSubmitter;
  /** Most chunks one entry may take. Default `HCS_MAX_CHUNKS` (64 KiB). */
  maxChunks?: number;
  log?: (line: string) => void;
  /** Releases what the submitter holds (the SDK client). */
  close?: () => void;
  /** Full public copies of holds kept in memory for `GET /hcs/vault`. Default 500. */
  keepHolds?: number;
}

/**
 * The public log. Implements the council's `logDecision` (`Actuators`) and `logTierChange` (`TierChangeLog`) ports.
 * Entries go out one at a time, in the order they were asked for.
 */
export class HcsLog {
  readonly topicId: string;
  readonly #submitter: TopicSubmitter;
  readonly #maxChunks: number;
  readonly #log: (line: string) => void;
  readonly #close: () => void;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #keepHolds: number;
  /** Meeting id -> the full public copy of a hold whose summary went to the topic. Oldest first. */
  readonly #holds = new Map<string, DecisionEntry>();

  constructor(options: HcsLogOptions) {
    this.topicId = options.topicId;
    this.#submitter = options.submitter;
    this.#maxChunks = options.maxChunks ?? HCS_MAX_CHUNKS;
    this.#log = options.log ?? ((line) => console.log(line));
    this.#close = options.close ?? (() => {});
    this.#keepHolds = options.keepHolds ?? 500;
  }

  close(): void {
    this.#close();
  }

  /**
   * The council's public copy of a meeting. The owner's chat text is dropped here too. A hold goes to the topic as its
   * one-message summary; its full copy stays here (`heldRecord`).
   */
  async logDecision(record: MeetingRecord): Promise<{ ref: string }> {
    const full = decisionEntry(record);
    if (record.decision.action !== "hold") return this.write(full);
    const written = await this.write(holdEntry(record));
    this.#holds.delete(full.id);
    this.#holds.set(full.id, full);
    for (const id of this.#holds.keys()) {
      if (this.#holds.size <= this.#keepHolds) break;
      this.#holds.delete(id);
    }
    return written;
  }

  /** The full public copy of a hold this log wrote as a summary, while it still keeps it. */
  heldRecord(meetingId: string): DecisionEntry | null {
    return this.#holds.get(meetingId) ?? null;
  }

  logTierChange(change: TierChange): Promise<{ ref: string }> {
    return this.write(tierChangeEntry(change));
  }

  /** The owner's goal for a vault (DES-932); the server reads the last one back after a restart. */
  logGoal(record: GoalRecord): Promise<{ ref: string }> {
    return this.write(goalEntry(record));
  }

  /** A sent move the chain reverted (the executor's `watchReverted`), after the decision that sent it. */
  logReverted(move: RevertedMove): Promise<{ ref: string }> {
    return this.write(revertedEntry(move));
  }

  /**
   * Writes one entry. The ref is `<topicId>@<sequence>`, or `<topicId>@<lowest>-<highest>` for a chunked entry: chunks
   * can reach consensus out of order and another writer's messages can land between them, so the range only says
   * where to look; the first transaction id in `submitted` names the entry exactly.
   */
  write(entry: HcsEntry): Promise<{ ref: string; submitted: Submitted }> {
    let bytes: Uint8Array;
    try {
      bytes = encodeForTopic(entry);
    } catch (error) {
      return Promise.reject(error);
    }
    const chunks = chunkCount(bytes);
    if (chunks > this.#maxChunks) {
      return Promise.reject(
        new Error(`HCS entry ${entry.kind} ${entry.id} is ${bytes.length} bytes, over ${this.#maxChunks} chunks`),
      );
    }
    const run = this.#queue.then(async () => {
      const submitted = await this.#submitter.submit(this.topicId, bytes, this.#maxChunks);
      const seq = submitted.sequenceNumbers;
      const low = Math.min(...seq);
      const high = Math.max(...seq);
      const ref = low === high ? `${this.topicId}@${low}` : `${this.topicId}@${low}-${high}`;
      this.#log(`[hcs] ${entry.kind} ${entry.id}: ${bytes.length} bytes in ${seq.length} chunk(s), ${ref}`);
      return { ref, submitted };
    });
    // A failed entry must not stop the ones queued after it.
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
