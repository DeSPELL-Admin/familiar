import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import { getAddress } from "viem";

/**
 * The vault owner's session (DES-826 shape, shared by the chat and the ERC-8004 registration): one EIP-712 signature
 * per vault, good for up to 24 hours, sent as the `x-familiar-session` header.
 *
 * Stand-in: the same names and signatures as shared/src/session.ts in DES-826 PR #24 (not merged yet). Once it is,
 * import these from "@familiar/shared" and delete this part of the file.
 */
export const OWNER_SESSION_HEADER = "x-familiar-session";
export const OWNER_SESSION_MAX_SECONDS = 24 * 60 * 60;

export const OWNER_SESSION_TYPES = {
  OwnerSession: [
    { name: "owner", type: "address" },
    { name: "chain", type: "string" },
    { name: "vault", type: "address" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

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

/** EIP-712 typed data (viem shape: no EIP712Domain type, bigint times), domain bound to the vault on its chain. */
export function ownerSessionTypedData(session: OwnerSession) {
  return {
    domain: {
      name: "Familiar",
      version: "1",
      chainId: CHAINS[session.chain].chainId,
      verifyingContract: session.vault,
    },
    types: OWNER_SESSION_TYPES,
    primaryType: "OwnerSession" as const,
    message: {
      owner: session.owner,
      chain: session.chain,
      vault: session.vault,
      issuedAt: BigInt(session.issuedAt),
      expiresAt: BigInt(session.expiresAt),
    },
  };
}

/** A new session for the vault, from now for `seconds` (24 hours at most). */
export function newOwnerSession(
  owner: Hex,
  chain: ChainKey,
  vault: Hex,
  nowMs: number = Date.now(),
  seconds: number = OWNER_SESSION_MAX_SECONDS,
): OwnerSession {
  const issuedAt = Math.floor(nowMs / 1000);
  return { owner: getAddress(owner), chain, vault: getAddress(vault), issuedAt, expiresAt: issuedAt + seconds };
}

/** The header value: base64url of the JSON {owner, chain, vault, issuedAt, expiresAt, signature}. */
export function encodeOwnerSession(signed: SignedOwnerSession): string {
  const json = JSON.stringify({
    owner: signed.owner,
    chain: signed.chain,
    vault: signed.vault,
    issuedAt: signed.issuedAt,
    expiresAt: signed.expiresAt,
    signature: signed.signature,
  });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* ── Web only, stays after the switch: eth_signTypedData_v4 input, and the session kept per vault ── */

/**
 * The JSON MetaMask's eth_signTypedData_v4 takes for a session: the EIP712Domain type spelled out and the times as
 * numbers (JSON has no bigint).
 */
export function ownerSessionSignRequest(session: OwnerSession): string {
  const typed = ownerSessionTypedData(session);
  return JSON.stringify({
    ...typed,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...typed.types,
    },
    message: { ...typed.message, issuedAt: session.issuedAt, expiresAt: session.expiresAt },
  });
}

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
