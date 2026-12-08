/**
 * The public decision log: one Memo transaction per meeting and per tier change, signed by the agent key.
 *
 * A memo holds a short line and the hash of the full record; the API serves the full record, so anyone can check the
 * two match. Memos are numbered per agent (`Memo log #214`). Without an RPC the log stays off-chain (signature null),
 * so the council still runs in tests and on a laptop.
 */
import { createHash } from "node:crypto";
import type { MemoWriter } from "./ports.ts";
import type { MemoEntry, MemoRef } from "./types.ts";

/** Memo program instruction data must fit in one transaction; stay well under it. */
export const MEMO_MAX_BYTES = 480;

export type Cluster = "devnet" | "mainnet-beta" | { custom: string };

export function explorerTx(signature: string, cluster: Cluster): string {
  const base = `https://explorer.solana.com/tx/${signature}`;
  if (cluster === "mainnet-beta") return base;
  if (cluster === "devnet") return `${base}?cluster=devnet`;
  return `${base}?cluster=custom&customUrl=${encodeURIComponent(cluster.custom)}`;
}

/** SHA-256 of the canonical JSON (keys sorted), first 16 bytes as hex. */
export function recordHash(record: unknown): string {
  return createHash("sha256").update(canonicalJson(record)).digest("hex").slice(0, 32);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** `familiar/1 <kind> #<seq> <hash> <line>`, cut to MEMO_MAX_BYTES. */
export function memoText(kind: MemoEntry["kind"], seq: number, hash: string, line: string): string {
  const head = `familiar/1 ${kind} #${seq} ${hash} `;
  const room = MEMO_MAX_BYTES - Buffer.byteLength(head);
  return head + cutBytes(line.replace(/\s+/g, " ").trim(), room);
}

function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(`${out}${ch}…`) > max) break;
    out += ch;
  }
  return `${out}…`;
}

export interface MemoLogOptions {
  writer: MemoWriter | null;
  cluster: Cluster;
  /** The next sequence number (continue an existing log). */
  firstSeq?: number;
  now: () => string;
  /** Called when a number is taken, before its transaction is sent: the state file writes it then. */
  onReserve?: () => void;
}

export class MemoLog {
  readonly entries: MemoEntry[] = [];
  readonly #writer: MemoWriter | null;
  readonly #cluster: Cluster;
  readonly #now: () => string;
  readonly #onReserve: (() => void) | undefined;
  #seq: number;
  /** One write at a time, so sequence numbers follow the order of the transactions. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: MemoLogOptions) {
    this.#writer = options.writer;
    this.#cluster = options.cluster;
    this.#seq = options.firstSeq ?? 1;
    this.#now = options.now;
    this.#onReserve = options.onReserve;
  }

  get onChain(): boolean {
    return this.#writer !== null;
  }

  /**
   * Logs one record. A failed send still keeps the entry (signature null) so the record and its hash are served; the
   * caller gets the error in `error`.
   */
  write(kind: MemoEntry["kind"], vault: string, record: unknown, line: string): Promise<MemoRef & { error?: string }> {
    const run = async () => {
      const seq = this.#seq++;
      const hash = recordHash(record);
      const text = memoText(kind, seq, hash, line);
      // The number is taken before the send: a crash during it must not let the next run reuse the number.
      this.#onReserve?.();
      let signature: string | null = null;
      let unconfirmed = false;
      let error: string | undefined;
      try {
        signature = (await this.#writer?.write(text))?.signature ?? null;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        // Sent, landing unknown: keep the signature so it can be checked, and never send it again.
        const sent = (e as { signature?: unknown }).signature;
        if (typeof sent === "string") {
          signature = sent;
          unconfirmed = true;
        }
      }
      const entry: MemoEntry = {
        kind,
        vault,
        seq,
        hash,
        text,
        signature,
        explorer: signature ? explorerTx(signature, this.#cluster) : null,
        at: this.#now(),
        ...(unconfirmed ? { unconfirmed: true as const } : {}),
      };
      this.entries.push(entry);
      const { kind: _k, vault: _v, text: _t, ...ref } = entry;
      return error ? { ...ref, error } : ref;
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  forVault(vault: string): MemoEntry[] {
    return this.entries.filter((e) => e.vault === vault);
  }

  /** For the state file: the log so far and the next number, so a restart never writes a number twice. */
  dump(): { entries: MemoEntry[]; nextSeq: number } {
    return { entries: this.entries, nextSeq: this.#seq };
  }

  restore(saved: { entries: MemoEntry[]; nextSeq: number }): void {
    let next = Math.max(this.#seq, saved.nextSeq);
    for (const e of saved.entries) {
      this.entries.push(e);
      next = Math.max(next, e.seq + 1);
    }
    this.#seq = next;
  }
}
