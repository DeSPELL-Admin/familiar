import bs58 from "bs58";
import {
  decodeSession,
  encodeSession,
  newSession,
  type OwnerSession,
  SESSION_CLOCK_SKEW_SECONDS,
  SESSION_SECONDS,
  type SignedOwnerSession,
  sessionMessage,
} from "./owner-message.ts";

/**
 * The owner's chat session in the browser (DES-1015, the session's shape and the server's check are in
 * lib/owner-message.ts and lib/owner-check.ts): one Phantom message signature per vault, kept in this browser until it
 * is a few minutes from its end, so the owner's chat lines go without a prompt each.
 */

/** Where sessions are kept; `localStorage` in the page, a stand-in in tests. */
export type SessionStore = Pick<Storage, "getItem" | "setItem">;

const KEY = "familiar.sol.chat-sessions.v1";
/** A session this close to its end is signed again rather than sent and refused halfway through a line. */
const RENEW_MARGIN_S = 5 * 60;

function pageStore(): SessionStore | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // storage blocked
  }
}

/** Everything stored, by vault; anything that is not an object of entries reads as empty. */
function readAll(store: SessionStore | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {}; // storage blocked, or not JSON
  }
}

function writeAll(store: SessionStore | null, all: Record<string, unknown>): void {
  try {
    store?.setItem(KEY, JSON.stringify(all));
  } catch {
    // storage blocked or full: signing again next time is the only cost
  }
}

/** A stored entry the server could accept by its form: the header's own checks, and a start before an end. */
function wellFormed(x: unknown): SignedOwnerSession | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  let s: ReturnType<typeof decodeSession>;
  try {
    s = decodeSession(encodeSession(x as SignedOwnerSession));
  } catch {
    return null; // a field that is not text
  }
  if (typeof s === "string") return null;
  return s.expiresAt > s.issuedAt && s.expiresAt - s.issuedAt <= SESSION_SECONDS ? s : null;
}

/**
 * The stored session for this vault, owner and site while it has more than a few minutes left; otherwise null. An
 * entry that is edited, broken or for anything else is ignored, never sent.
 */
export function storedSession(
  site: string,
  vault: string,
  owner: string,
  nowMs = Date.now(),
  store: SessionStore | null = pageStore(),
): SignedOwnerSession | null {
  const s = wellFormed(readAll(store)[vault]);
  if (!s || s.site !== site.toLowerCase() || s.vault !== vault || s.owner !== owner) return null;
  const now = nowMs / 1000;
  if (s.issuedAt > now + SESSION_CLOCK_SKEW_SECONDS) return null;
  return s.expiresAt - RENEW_MARGIN_S > now ? s : null;
}

/** Keeps the session for its vault, dropping entries that ended or are broken. */
export function storeSession(
  s: SignedOwnerSession,
  nowMs = Date.now(),
  store: SessionStore | null = pageStore(),
): void {
  const all = readAll(store);
  for (const [k, v] of Object.entries(all)) {
    const kept = wellFormed(v);
    if (!kept || !(kept.expiresAt > nowMs / 1000)) delete all[k];
  }
  all[s.vault] = s;
  writeAll(store, all);
}

/** Forgets the vault's session (after the server refused it), so the next line signs a new one. */
export function clearSession(vault: string, store: SessionStore | null = pageStore()): void {
  const all = readAll(store);
  if (!(vault in all)) return;
  delete all[vault];
  writeAll(store, all);
}

/**
 * The `x-familiar-session` header for the owner's chat line: the stored session while it has time left, otherwise a
 * new one Phantom signs (then stored). `fresh` says it was just signed. `sign` throws when the owner says no.
 */
export async function chatSession(o: {
  site: string;
  vault: string;
  owner: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
  now?: () => number;
  store?: SessionStore | null;
}): Promise<{ header: string; fresh: boolean }> {
  const now = o.now ?? Date.now;
  const store = o.store === undefined ? pageStore() : o.store;
  const kept = storedSession(o.site, o.vault, o.owner, now(), store);
  if (kept) return { header: encodeSession(kept), fresh: false };
  const session: OwnerSession = newSession(o.site, o.vault, o.owner, now());
  const signature = await o.sign(new TextEncoder().encode(sessionMessage(session)));
  const signed: SignedOwnerSession = { ...session, signature: bs58.encode(signature) };
  storeSession(signed, now(), store);
  return { header: encodeSession(signed), fresh: true };
}
