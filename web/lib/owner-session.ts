import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";

/**
 * The vault owner's session (DES-826 shape, shared by the chat and the ERC-8004 registration): one EIP-712 signature
 * per vault, good for up to 24 hours, sent as the `X-Familiar-Session` header.
 *
 * Stand-in: the same types and names as the `session` module DES-826 adds to @familiar/shared (branch
 * dev/des-826-identity-owner, not merged yet). Once it is, import from "@familiar/shared" and delete this file.
 */
export interface OwnerSession {
  owner: Hex;
  chain: ChainKey;
  vault: Hex;
  /** Unix seconds. */
  issuedAt: number;
  /** Unix seconds, at most 24 hours after issuedAt. */
  expiresAt: number;
}

export interface SignedOwnerSession extends OwnerSession {
  signature: Hex;
}

export const OWNER_SESSION_HEADER = "X-Familiar-Session";
export const OWNER_SESSION_MAX_SECONDS = 86_400;

/** EIP-712 typed data for eth_signTypedData_v4, domain bound to the vault on its chain. */
export function ownerSessionTypedData(session: OwnerSession) {
  return {
    domain: {
      name: "Familiar",
      version: "1",
      chainId: CHAINS[session.chain].chainId,
      verifyingContract: session.vault,
    },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      OwnerSession: [
        { name: "owner", type: "address" },
        { name: "chain", type: "string" },
        { name: "vault", type: "address" },
        { name: "issuedAt", type: "uint256" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "OwnerSession",
    message: session,
  } as const;
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The header value: base64url of the JSON {owner, chain, vault, issuedAt, expiresAt, signature}. */
export function encodeOwnerSession(s: SignedOwnerSession): string {
  const { owner, chain, vault, issuedAt, expiresAt, signature } = s;
  return base64url(JSON.stringify({ owner, chain, vault, issuedAt, expiresAt, signature }));
}

/** A new session for the vault, starting now. */
export function newOwnerSession(input: { owner: Hex; chain: ChainKey; vault: Hex }, nowMs = Date.now()): OwnerSession {
  const issuedAt = Math.floor(nowMs / 1000);
  return { ...input, issuedAt, expiresAt: issuedAt + OWNER_SESSION_MAX_SECONDS };
}

/* ── Kept per vault in this browser, so the chat and the registration reuse one signature ── */

const KEY = "familiar.owner-sessions.v1";
/** A session this close to its end is signed again rather than sent and refused halfway. */
const RENEW_MARGIN_S = 10 * 60;

const keyOf = (chain: ChainKey, vault: string) => `${chain}:${vault.toLowerCase()}`;

function readAll(): Record<string, SignedOwnerSession> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, SignedOwnerSession>) : {};
  } catch {
    return {};
  }
}

/** The stored session for the vault and owner while it has more than a few minutes left; otherwise null. */
export function storedOwnerSession(
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  nowMs = Date.now(),
): SignedOwnerSession | null {
  const s = readAll()[keyOf(chain, vault)];
  if (!s || typeof s.signature !== "string" || typeof s.expiresAt !== "number") return null;
  if (s.owner.toLowerCase() !== owner.toLowerCase()) return null;
  return s.expiresAt - RENEW_MARGIN_S > nowMs / 1000 ? s : null;
}

/** Keeps the session for the vault (best effort: a blocked storage only means signing again next time). */
export function storeOwnerSession(s: SignedOwnerSession, nowMs = Date.now()): void {
  const all = readAll();
  for (const [k, v] of Object.entries(all)) if (!(v.expiresAt > nowMs / 1000)) delete all[k];
  all[keyOf(s.chain, s.vault)] = s;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // storage blocked or full
  }
}
