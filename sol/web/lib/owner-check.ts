import { createHash, createPublicKey, verify } from "node:crypto";
import bs58 from "bs58";
import { agentUrl, type OwnerCheck } from "./agent-proxy.ts";
import { OWNER_HEADER, ownerMessage, SIGNATURE_HEADER, SIGNED_AT_HEADER } from "./owner-message.ts";

/**
 * The owner check on the agent's two writes (lib/agent-proxy.ts): the page signs a short message in Phantom
 * (lib/owner-sign.ts) and sends it in three headers. The Next server verifies the Ed25519 signature, that it is fresh
 * and not used before, and that the signer is the vault's owner as the agent reports it (GET /vaults/<vault>).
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

/** The vault a write is for: /vaults/<vault>/meetings directly, /signatures/<id> through the agent's request. */
export type VaultOf = (path: string) => Promise<string | null>;
/** The vault's owner as the agent reads it. */
export type OwnerOf = (vault: string) => Promise<string | null>;

async function agentJson(path: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(`${agentUrl()}${path}`, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function agentLookups(fetchImpl: typeof fetch = fetch): { vaultOf: VaultOf; ownerOf: OwnerOf } {
  return {
    async vaultOf(path) {
      const ofVault = /^\/vaults\/([^/]+)\/(?:meetings|goal)$/.exec(path);
      if (ofVault) return ofVault[1] ?? null;
      const request = /^\/signatures\/([^/]+)$/.exec(path);
      if (!request) return null;
      const r = await agentJson(path, fetchImpl);
      return typeof r?.vault === "string" ? r.vault : null;
    },
    async ownerOf(vault) {
      const v = await agentJson(`/vaults/${encodeURIComponent(vault)}`, fetchImpl);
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
    if (!vault) return false;
    return (await lookups.ownerOf(vault)) === owner;
  };
}
