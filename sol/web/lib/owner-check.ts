import { createHash, createPublicKey, verify } from "node:crypto";
import bs58 from "bs58";
import { agentUrl, type OwnerCheck } from "./agent-proxy.ts";
import {
  decodeSession,
  HOST,
  OWNER_HEADER,
  ownerMessage,
  SESSION_CLOCK_SKEW_SECONDS,
  SESSION_HEADER,
  SESSION_SECONDS,
  SIGNATURE_HEADER,
  SIGNED_AT_HEADER,
  sessionMessage,
} from "./owner-message.ts";

/**
 * The owner check on the agent's writes (lib/agent-proxy.ts). Goal, meetings and signature answers: the page signs a
 * short message for that one write in Phantom (lib/owner-sign.ts) and sends it in three headers; the Next server
 * verifies the Ed25519 signature, that it is fresh and not used before, and that the signer is the vault's owner as
 * the agent reports it (GET /vaults/<vault>). The chat's way in (POST /vaults/<vault>/ask, DES-1015) takes the owner's
 * chat session instead (one signature for an hour, lib/owner-session.ts), so a chat line needs no prompt of its own.
 */

/** How long a signed write stays good, and how far the page's clock may run ahead. */
const MAX_AGE_MS = 120_000;
const MAX_AHEAD_MS = 30_000;

export function bodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

// Ed25519 public keys in SPKI DER: a fixed 12-byte prefix, then the 32-byte key.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function verifyEd25519(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, publicKey]), format: "der", type: "spki" });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}

function decode58(value: string | null): Uint8Array | null {
  if (!value) return null;
  try {
    return bs58.decode(value);
  } catch {
    return null;
  }
}

/**
 * The vault a write is for: /vaults/<vault>/meetings directly, /signatures/<id> through the agent's request;
 * "unavailable" when the agent could not be read for it.
 */
export type VaultOf = (path: string) => Promise<string | null | "unavailable">;
/**
 * The vault's owner as the agent reads it; null when the agent has no such vault, "unavailable" when the agent could
 * not be read (down, slow, an error), so a good signature or session is not taken for a stranger's.
 */
export type OwnerOf = (vault: string) => Promise<string | null | "unavailable">;

async function agentJson(
  path: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | null | "unavailable"> {
  try {
    const res = await fetchImpl(`${agentUrl()}${path}`, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) return null;
    if (!res.ok) return "unavailable";
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** True for the owner, false for anyone else, "unavailable" when the agent could not say. */
async function isOwner(ownerOf: OwnerOf, vault: string, claimed: string): Promise<boolean | "unavailable"> {
  const owner = await ownerOf(vault);
  return owner === "unavailable" ? owner : owner === claimed;
}

export function agentLookups(fetchImpl: typeof fetch = fetch): { vaultOf: VaultOf; ownerOf: OwnerOf } {
  return {
    async vaultOf(path) {
      const ofVault = /^\/vaults\/([^/]+)\/(?:meetings|goal)$/.exec(path);
      if (ofVault) return ofVault[1] ?? null;
      const request = /^\/signatures\/([^/]+)$/.exec(path);
      if (!request) return null;
      const r = await agentJson(path, fetchImpl);
      if (r === "unavailable") return r;
      return typeof r?.vault === "string" ? r.vault : null;
    },
    async ownerOf(vault) {
      const v = await agentJson(`/vaults/${encodeURIComponent(vault)}`, fetchImpl);
      if (v === "unavailable") return v;
      return typeof v?.owner === "string" ? v.owner : null;
    },
  };
}

/**
 * The wallet-signature owner check. `seen` remembers signatures already used (until they would expire anyway), so a
 * captured request cannot be sent twice.
 */
export function walletOwnerCheck(
  lookups: { vaultOf: VaultOf; ownerOf: OwnerOf } = agentLookups(),
  now: () => number = Date.now,
  seen: Map<string, number> = new Map(),
): OwnerCheck {
  return async (req, path, body) => {
    const owner = req.headers.get(OWNER_HEADER);
    const signedAt = req.headers.get(SIGNED_AT_HEADER);
    const signatureText = req.headers.get(SIGNATURE_HEADER);
    const key = decode58(owner);
    const signature = decode58(signatureText);
    if (!owner || !signedAt || !signatureText || !key || !signature) return false;

    const at = Date.parse(signedAt);
    const t = now();
    if (!Number.isFinite(at) || t - at > MAX_AGE_MS || at - t > MAX_AHEAD_MS) return false;
    for (const [s, expires] of seen) if (expires < t) seen.delete(s);
    if (seen.has(signatureText)) return false;

    const message = new TextEncoder().encode(ownerMessage(path, bodyHash(body), signedAt));
    if (!verifyEd25519(message, signature, key)) return false;

    // Spent before the first await, so two copies sent at once can't both pass. A refused one stays spent: the page
    // signs a new message for every try. (One web server holds this in memory; several would need a shared store.)
    seen.set(signatureText, at + MAX_AGE_MS);
    const vault = await lookups.vaultOf(path);
    if (vault === "unavailable") return vault;
    if (!vault) return false;
    return isOwner(lookups.ownerOf, vault, owner);
  };
}

/** The vault of the chat's way in, POST /vaults/<vault>/ask; null for any other path. */
export function askVault(path: string): string | null {
  return /^\/vaults\/([^/]+)\/ask$/.exec(path)?.[1] ?? null;
}

/** The production site and local development, when SOL_SITE_HOSTS is unset or blank. */
export const DEFAULT_SITE_HOSTS: readonly string[] = [
  "sol.familiar.despell.io",
  "sol.localhost",
  "localhost",
  "127.0.0.1",
];

/**
 * The hosts this web app is served at (DES-1019), from one setting: SOL_SITE_HOSTS, comma-separated. A chat session
 * signed for any other site is refused, whatever Host header the request carries, since the caller picks that. Unset
 * or blank: DEFAULT_SITE_HOSTS. Set: only its well-formed entries, so a setting with none opens no chat at all. Read
 * when the proxy route loads (in production once per server, on its first /api/agent request; `next dev` may load it
 * again), which warns about the entries it drops so a typo is not just a 403 on every chat line.
 */
export function siteHosts(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
): string[] {
  const raw = env.SOL_SITE_HOSTS?.trim();
  if (!raw) return [...DEFAULT_SITE_HOSTS];
  const entries = raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  const hosts = entries.filter((h) => HOST.test(h));
  const dropped = entries.filter((h) => !HOST.test(h));
  if (dropped.length > 0) warn(`SOL_SITE_HOSTS: left out ${dropped.join(", ")} (a host name with an optional port)`);
  if (hosts.length === 0) warn("SOL_SITE_HOSTS has no host in it: every chat session is refused");
  return hosts;
}

/** A local development name: localhost, 127.0.0.1 or a name under .localhost. */
const LOCAL_NAME = /^(localhost|127\.0\.0\.1|[a-z0-9.-]+\.localhost)$/;

/**
 * Whether a session's site is one of `hosts`. A host listed with a port matches only that port. A local name listed
 * without one matches it on any port (dev servers move); any other host without one only on the default port, as the
 * page's `location.host` then names no port, since another port is another origin.
 */
export function siteAllowed(site: string, hosts: readonly string[]): boolean {
  const name = site.replace(/:\d{1,5}$/, "");
  return hosts.some((h) => h === site || (LOCAL_NAME.test(h) && h === name));
}

/**
 * The chat session check (DES-1015): the `x-familiar-session` header holds a session for one of this web app's own
 * hosts (`sites`, SOL_SITE_HOSTS; DES-1019: not the request's Host header) and this vault, begun no later than a few
 * minutes from now, not ended, at most SESSION_SECONDS long, signed by its owner, who is the vault's owner as the agent
 * reads it. "unsigned" without a session or with one that is not one (the page signs one); false for a session that is
 * refused; "unavailable" when the agent could not be read.
 */
export function sessionOwnerCheck(
  ownerOf: OwnerOf = agentLookups().ownerOf,
  now: () => number = Date.now,
  sites: readonly string[] = siteHosts(),
): OwnerCheck {
  return async (req, path) => {
    const vault = askVault(path);
    if (!vault) return false;
    const s = decodeSession(req.headers.get(SESSION_HEADER));
    if (s === "missing" || s === "malformed") return "unsigned";
    if (!siteAllowed(s.site, sites) || s.vault !== vault) return false;
    const t = now() / 1000;
    if (s.issuedAt > t + SESSION_CLOCK_SKEW_SECONDS || !(s.expiresAt > t)) return false;
    if (!(s.expiresAt > s.issuedAt) || s.expiresAt - s.issuedAt > SESSION_SECONDS) return false;
    const key = decode58(s.owner);
    const signature = decode58(s.signature);
    if (!key || !signature) return false;
    if (!verifyEd25519(new TextEncoder().encode(sessionMessage(s)), signature, key)) return false;
    return isOwner(ownerOf, vault, s.owner);
  };
}

/** The check the proxy uses: the chat session on the chat's way in, a signature for that one write everywhere else. */
export function vaultOwnerCheck(
  lookups: { vaultOf: VaultOf; ownerOf: OwnerOf } = agentLookups(),
  now: () => number = Date.now,
  sites: readonly string[] = siteHosts(),
): OwnerCheck {
  const wallet = walletOwnerCheck(lookups, now);
  const session = sessionOwnerCheck(lookups.ownerOf, now, sites);
  return (req, path, body) => (askVault(path) ? session(req, path, body) : wallet(req, path, body));
}
