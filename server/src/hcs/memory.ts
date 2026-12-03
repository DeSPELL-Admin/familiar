/**
 * An in-memory HCS topic for tests and the dry-run demo. It chunks a message the way the Hedera SDK does (1024-byte
 * slices, every chunk tagged with the first transaction id, its number and the total) and serves the chunks through a
 * `fetch` shaped like the Mirror Node's `GET /api/v1/topics/{id}/messages`, pagination included.
 */
import { HCS_CHUNK_BYTES } from "@familiar/shared";
import type { Submitted, TopicSubmitter } from "./log.ts";
import type { MirrorTopicMessage } from "./mirror.ts";

export interface MemoryTopicOptions {
  payer?: string;
  /** Consensus time of the first message, in seconds. */
  startSec?: number;
  /** Messages per Mirror page. */
  pageSize?: number;
}

export class MemoryTopic implements TopicSubmitter {
  readonly messages: MirrorTopicMessage[] = [];
  readonly payer: string;
  readonly #pageSize: number;
  #clockNs: bigint;
  /** Set to make the next submit stop after this many chunks (a write that failed half way). */
  failAfterChunks: number | null = null;

  constructor(options: MemoryTopicOptions = {}) {
    this.payer = options.payer ?? "0.0.11716147";
    this.#pageSize = options.pageSize ?? 100;
    this.#clockNs = BigInt(options.startSec ?? 1_796_300_000) * 1_000_000_000n;
  }

  async submit(_topicId: string, message: Uint8Array, maxChunks: number): Promise<Submitted> {
    const total = Math.max(1, Math.ceil(message.length / HCS_CHUNK_BYTES));
    if (total > maxChunks) throw new Error(`Message with size ${message.length} too long for ${maxChunks} chunks`);
    const validStart = this.#tick();
    const initial = { account_id: this.payer, nonce: 0, scheduled: false, transaction_valid_start: validStart };
    const sequenceNumbers: number[] = [];
    for (let n = 1; n <= total; n++) {
      if (this.failAfterChunks !== null && n > this.failAfterChunks) {
        this.failAfterChunks = null;
        throw new Error(`chunk ${n} of ${total} failed`);
      }
      const sequence = this.messages.length + 1;
      this.messages.push({
        consensus_timestamp: this.#tick(),
        message: Buffer.from(message.slice((n - 1) * HCS_CHUNK_BYTES, n * HCS_CHUNK_BYTES)).toString("base64"),
        payer_account_id: this.payer,
        sequence_number: sequence,
        chunk_info: { initial_transaction_id: initial, number: n, total },
      });
      sequenceNumbers.push(sequence);
    }
    return { transactionId: `${this.payer}@${validStart}`, sequenceNumbers };
  }

  /** Adds a raw message as someone else would (another payer, a stray chunk). */
  push(message: Omit<MirrorTopicMessage, "sequence_number" | "consensus_timestamp">): void {
    this.messages.push({ ...message, sequence_number: this.messages.length + 1, consensus_timestamp: this.#tick() });
  }

  /**
   * Mirror Node `GET /api/v1/topics/{id}/messages?sequencenumber=gte:N&order=asc&limit=L` with `links.next`. Like the
   * real one, it answers 400 to a sequence number filter below 1 (`gt:0`).
   */
  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const filter = url.searchParams.get("sequencenumber") ?? "gte:1";
    const [, op, raw] = /^(gte?|eq):?(\d+)$/.exec(filter) ?? [];
    const n = Number(raw);
    if (!op || !(n >= 1)) {
      const body = { _status: { messages: [{ message: "Invalid parameter: sequencenumber" }] } };
      return new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } });
    }
    const matches = (seq: number) => (op === "eq" ? seq === n : op === "gt" ? seq > n : seq >= n);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), this.#pageSize);
    const after = url.searchParams.get("timestamp")?.replace(/^gt:/, "") ?? null;
    const rest = this.messages.filter(
      (m) => matches(m.sequence_number) && (after === null || m.consensus_timestamp > after),
    );
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    const next =
      rest.length > page.length && last
        ? `${url.pathname}?sequencenumber=${filter}&order=asc&limit=${limit}&timestamp=gt:${last.consensus_timestamp}`
        : null;
    return new Response(JSON.stringify({ messages: page, links: { next } }), {
      headers: { "content-type": "application/json" },
    });
  };

  #tick(): string {
    this.#clockNs += 1_000_000n;
    const s = this.#clockNs / 1_000_000_000n;
    const ns = this.#clockNs % 1_000_000_000n;
    return `${s}.${ns.toString().padStart(9, "0")}`;
  }
}
