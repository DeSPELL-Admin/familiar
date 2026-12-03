/**
 * Writes council decisions and tier changes to the HCS topic (DES-820). One entry is one JSON document
 * (`@familiar/shared` `HcsEntry`); over 1024 bytes it goes out as several HCS chunks that share the first chunk's
 * transaction id, and the Mirror Node reader (`mirror.ts`) joins them again.
 */
import {
  chunkCount,
  decisionEntry,
  encodeEntry,
  HCS_MAX_CHUNKS,
  type HcsEntry,
  type MeetingRecord,
  type TierChange,
  tierChangeEntry,
} from "@familiar/shared";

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

  constructor(options: HcsLogOptions) {
    this.topicId = options.topicId;
    this.#submitter = options.submitter;
    this.#maxChunks = options.maxChunks ?? HCS_MAX_CHUNKS;
    this.#log = options.log ?? ((line) => console.log(line));
    this.#close = options.close ?? (() => {});
  }

  close(): void {
    this.#close();
  }

  /** The council's public copy of a meeting. The owner's chat text is dropped here too. */
  logDecision(record: MeetingRecord): Promise<{ ref: string }> {
    return this.write(decisionEntry(record));
  }

  logTierChange(change: TierChange): Promise<{ ref: string }> {
    return this.write(tierChangeEntry(change));
  }

  /** Writes one entry. The ref is `<topicId>@<first sequence>` or `<topicId>@<first>-<last>` for a chunked entry. */
  write(entry: HcsEntry): Promise<{ ref: string; submitted: Submitted }> {
    const bytes = encodeEntry(entry);
    const chunks = chunkCount(bytes);
    if (chunks > this.#maxChunks) {
      return Promise.reject(
        new Error(`HCS entry ${entry.kind} ${entry.id} is ${bytes.length} bytes, over ${this.#maxChunks} chunks`),
      );
    }
    const run = this.#queue.then(async () => {
      const submitted = await this.#submitter.submit(this.topicId, bytes, this.#maxChunks);
      const seq = submitted.sequenceNumbers;
      const ref = seq.length > 1 ? `${this.topicId}@${seq[0]}-${seq.at(-1)}` : `${this.topicId}@${seq[0]}`;
      this.#log(`[hcs] ${entry.kind} ${entry.id}: ${bytes.length} bytes in ${seq.length} chunk(s), ${ref}`);
      return { ref, submitted };
    });
    // A failed entry must not stop the ones queued after it.
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
