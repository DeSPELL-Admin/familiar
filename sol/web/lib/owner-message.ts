/**
 * The message the owner signs in Phantom before the agent's writes (open a meeting, answer a signature request), shared
 * by the page (lib/owner-sign.ts) and the Next server's check (lib/owner-check.ts). The path and the body's hash bind
 * the signature to that one write.
 */

export const OWNER_HEADER = "x-familiar-owner";
export const SIGNED_AT_HEADER = "x-familiar-signed-at";
export const SIGNATURE_HEADER = "x-familiar-signature";

export function ownerMessage(path: string, bodyHashHex: string, signedAt: string): string {
  return `Familiar: I own this vault and send this request.\n\nRequest: POST ${path}\nBody SHA-256: ${bodyHashHex}\nSigned at: ${signedAt}`;
}

/* ── The owner's chat session (DES-1015) ── */

/**
 * The owner's chat session, the Solana form of the Ethereum app's (x-familiar-session): one Phantom message signature
 * per vault that the Next server accepts on the chat's way in (POST /vaults/<vault>/ask) until it ends, so a chat line
 * needs no prompt of its own. Bound to this site, the vault and its owner; the server also checks the owner is the
 * vault's owner as the agent reads it. The agent is not involved: it trusts the web server's admin token.
 *
 *   header  x-familiar-session: base64url(JSON {site, vault, owner, issuedAt, expiresAt, signature})
 *
 * Times are unix seconds; `signature` is the base58 Ed25519 signature over `sessionMessage`.
 */
export const SESSION_HEADER = "x-familiar-session";
/** How long a session lasts: short, so a header that leaks opens the chat for an hour at most. */
export const SESSION_SECONDS = 60 * 60;
/** How far ahead of the server's clock `issuedAt` may be (a browser's clock may run fast). */
export const SESSION_CLOCK_SKEW_SECONDS = 300;

export interface OwnerSession {
  /**
   * The site's host as the page sees it (`location.host`). The server takes only its own hosts (SOL_SITE_HOSTS), never
   * the request's Host header (DES-1019).
   */
  site: string;
  vault: string;
  owner: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedOwnerSession extends OwnerSession {
  signature: string;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** A site as sessions name it: a lowercase host name or IPv4 address, with an optional port. */
export const HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;

export function sessionMessage(s: OwnerSession): string {
  const at = (t: number) => new Date(t * 1000).toISOString();
  return [
    "Familiar: I own this vault and open a chat session on this site.",
    "",
    `Site: ${s.site}`,
    `Vault: ${s.vault}`,
    `Owner: ${s.owner}`,
    `Issued at: ${at(s.issuedAt)}`,
    `Expires at: ${at(s.expiresAt)}`,
  ].join("\n");
}

/** A session from now for `seconds` (default SESSION_SECONDS), ready to sign. */
export function newSession(
  site: string,
  vault: string,
  owner: string,
  nowMs: number = Date.now(),
  seconds: number = SESSION_SECONDS,
): OwnerSession {
  const issuedAt = Math.floor(nowMs / 1000);
  return { site: site.toLowerCase(), vault, owner, issuedAt, expiresAt: issuedAt + seconds };
}

export function encodeSession(s: SignedOwnerSession): string {
  const json = JSON.stringify({
    site: s.site,
    vault: s.vault,
    owner: s.owner,
    issuedAt: s.issuedAt,
    expiresAt: s.expiresAt,
    signature: s.signature,
  });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Reads a header value back into a signed session, checking only its form (the signature, times and owner are the
 * server's to check). "missing" without a header, "malformed" for anything else that is not one session.
 */
export function decodeSession(header: string | null | undefined): SignedOwnerSession | "missing" | "malformed" {
  if (header === null || header === undefined || header === "") return "missing";
  if (header.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(header)) return "malformed";
  let raw: unknown;
  try {
    const b64 = header.replace(/-/g, "+").replace(/_/g, "/");
    raw = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
  } catch {
    return "malformed";
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "malformed";
  const s = raw as Record<string, unknown>;
  const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  if (
    typeof s.site !== "string" ||
    !HOST.test(s.site) ||
    typeof s.vault !== "string" ||
    !BASE58.test(s.vault) ||
    typeof s.owner !== "string" ||
    !BASE58.test(s.owner) ||
    !time(s.issuedAt) ||
    !time(s.expiresAt) ||
    typeof s.signature !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(s.signature)
  ) {
    return "malformed";
  }
  return {
    site: s.site,
    vault: s.vault,
    owner: s.owner,
    issuedAt: s.issuedAt,
    expiresAt: s.expiresAt,
    signature: s.signature,
  };
}
