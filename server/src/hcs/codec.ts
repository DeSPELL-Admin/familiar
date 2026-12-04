/**
 * The bytes an entry takes on the topic (DES-828, to keep the topic's cost down).
 *
 * - A `decision` (a meeting that moved, or tried to) is the full meeting record, about 32 chunks as JSON. It goes out
 *   as one readable header line, a newline, then the entry's JSON compressed with brotli and written in base64:
 *
 *     {"p":"familiar/1","kind":"decision","id":"…","chain":"…","vault":"0x…","action":"move","outcome":"handed-over","z":"br64"}
 *     G6sYAByH…
 *
 *   That is 5 to 7 chunks. Every chunk stays printable text, and the first one on HashScan still says what the entry
 *   is. Read back, it is the same JSON.
 * - A `hold` summary and a `tier-change` fit one message and go as plain JSON, as every entry did before.
 *
 * The reader takes both: plain JSON (older entries included) has no newline, since JSON.stringify escapes them.
 */
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import {
  encodeEntry,
  HCS_CHUNK_BYTES,
  HCS_MAX_CHUNKS,
  HCS_PROTOCOL,
  type HcsEntry,
  parseEntry,
} from "@familiar/shared";

/** Header tag of a compressed entry: brotli, then base64. */
export const COMPRESSED = "br64";

/**
 * The most JSON a compressed entry may hold. The reader stops unpacking past it, so the writer refuses a larger entry
 * instead of writing one nobody can read back. Records are about 32 KB.
 */
export const MAX_JSON_BYTES = HCS_MAX_CHUNKS * HCS_CHUNK_BYTES * 4;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes the log writes for an entry. Throws for a decision whose JSON is over `MAX_JSON_BYTES`. */
export function encodeForTopic(entry: HcsEntry): Uint8Array {
  if (entry.kind !== "decision") return encodeEntry(entry);
  const json = encodeEntry(entry);
  if (json.length > MAX_JSON_BYTES) {
    throw new Error(
      `HCS entry ${entry.kind} ${entry.id} is ${json.length} bytes of JSON, over the ${MAX_JSON_BYTES} a reader unpacks`,
    );
  }
  const packed = brotliCompressSync(json, {
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: json.length,
    },
  });
  const header = {
    p: entry.p,
    kind: entry.kind,
    id: entry.id,
    chain: entry.chain,
    vault: entry.vault,
    action: entry.record.decision.action,
    outcome: entry.record.outcome,
    z: COMPRESSED,
  };
  return new TextEncoder().encode(`${JSON.stringify(header)}\n${Buffer.from(packed).toString("base64")}`);
}

/**
 * Reads a joined entry: plain JSON, or a header line and a compressed body. null for anything this reader does not
 * understand, or a compressed body that does not match its header, so a stray message cannot break the read.
 */
export function decodeFromTopic(bytes: Uint8Array): HcsEntry | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const newline = text.indexOf("\n");
  if (newline < 0) return parseEntry(bytes);
  let header: unknown;
  try {
    header = JSON.parse(text.slice(0, newline));
  } catch {
    return null;
  }
  if (typeof header !== "object" || header === null) return null;
  const h = header as Record<string, unknown>;
  if (h.p !== HCS_PROTOCOL || h.z !== COMPRESSED) return null;
  const body = text.slice(newline + 1);
  if (!BASE64.test(body)) return null;
  let json: Buffer;
  try {
    json = brotliDecompressSync(Buffer.from(body, "base64"), { maxOutputLength: MAX_JSON_BYTES });
  } catch {
    return null;
  }
  const entry = parseEntry(json);
  if (!entry) return null;
  if (entry.kind !== h.kind || entry.id !== h.id || entry.chain !== h.chain || entry.vault !== h.vault) return null;
  // HashScan readers see only the header: what it says the meeting did must be what the record says.
  if (entry.kind === "decision" && (h.action !== entry.record.decision.action || h.outcome !== entry.record.outcome)) {
    return null;
  }
  return entry;
}
