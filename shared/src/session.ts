/**
 * The owner's session (DES-826, shared with the chat in DES-828): one EIP-712 signature per vault, made in the browser
 * after the vault is created, that the server's owner-only routes accept for up to 24 hours. The server checks that the
 * signer is the session's owner and that the vault's on-chain `owner()` is that address, so a session holds for the
 * owner of a real vault only, and only until it expires.
 *
 *   domain       { name: "Familiar", version: "1", chainId: <the vault's chain>, verifyingContract: <the vault> }
 *   OwnerSession { owner: address, chain: string, vault: address, issuedAt: uint256, expiresAt: uint256 }
 *   header       X-Familiar-Session: base64url(JSON {owner, chain, vault, issuedAt, expiresAt, signature})
 *
 * Times are unix seconds. Signatures are recovered as an EOA's (ERC-1271 smart wallets are not supported).
 */
import { getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress } from "viem";
import { CHAIN_KEYS, CHAINS, type ChainKey } from "./chains.ts";
import type { Hex } from "./snapshot.ts";

/** The request header that carries a signed session (lower case, as Node reports headers). */
export const OWNER_SESSION_HEADER = "x-familiar-session";
/** The longest a session may last (24 hours). */
export const OWNER_SESSION_MAX_SECONDS = 24 * 60 * 60;
/** How far ahead of the server's clock `issuedAt` may be (a browser's clock may run fast). */
export const OWNER_SESSION_CLOCK_SKEW_SECONDS = 300;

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
  /** Unix seconds; at most 24 hours after `issuedAt`. */
  expiresAt: number;
}

export interface SignedOwnerSession extends OwnerSession {
  /** The owner's 65-byte EIP-712 signature (`eth_signTypedData_v4`). */
  signature: Hex;
}

/** Why a session was not accepted: `missing` and `malformed` mean no session (401), the rest a refused one (403). */
export type OwnerSessionFailure = "missing" | "malformed" | "expired" | "not_yet_valid" | "too_long" | "not_owner";

export class OwnerSessionError extends Error {
  readonly reason: OwnerSessionFailure;

  constructor(reason: OwnerSessionFailure, message: string) {
    super(message);
    this.name = "OwnerSessionError";
    this.reason = reason;
  }

  /** The HTTP status for this failure. */
  get status(): 401 | 403 {
    return this.reason === "missing" || this.reason === "malformed" ? 401 : 403;
  }
}

/** The typed data the owner signs, for viem/wagmi `signTypedData` (EIP712Domain is derived by the wallet library). */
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

/** A session from now for `seconds` (default 24 hours), ready to sign. */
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

/** The header value for a signed session. */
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

/** Reads a header value back into a signed session; throws `OwnerSessionError` ("missing" or "malformed"). */
export function decodeOwnerSession(header: string | string[] | null | undefined): SignedOwnerSession {
  if (header === undefined || header === null || header === "") {
    throw new OwnerSessionError(
      "missing",
      `sign in as the vault's owner: the ${OWNER_SESSION_HEADER} header is missing`,
    );
  }
  if (Array.isArray(header) || header.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(header)) {
    throw new OwnerSessionError("malformed", `the ${OWNER_SESSION_HEADER} header is not one base64url session`);
  }
  let raw: unknown;
  try {
    const b64 = header.replace(/-/g, "+").replace(/_/g, "/");
    raw = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
  } catch {
    throw new OwnerSessionError("malformed", `the ${OWNER_SESSION_HEADER} header is not base64url JSON`);
  }
  const s = raw as Record<string, unknown>;
  const bad = (what: string): never => {
    throw new OwnerSessionError("malformed", `the session's ${what}`);
  };
  if (typeof s !== "object" || s === null) bad("value is not an object");
  if (typeof s.owner !== "string" || !isAddress(s.owner, { strict: false })) bad("owner is not an address");
  if (typeof s.vault !== "string" || !isAddress(s.vault, { strict: false })) bad("vault is not an address");
  if (typeof s.chain !== "string" || !(CHAIN_KEYS as readonly string[]).includes(s.chain)) {
    bad(`chain is not one of ${CHAIN_KEYS.join(", ")}`);
  }
  for (const field of ["issuedAt", "expiresAt"] as const) {
    const v = s[field];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) bad(`${field} is not unix seconds`);
  }
  if (typeof s.signature !== "string" || !isHex(s.signature) || s.signature.length !== 132) {
    bad("signature is not 65 bytes of 0x hex");
  }
  return {
    owner: getAddress(s.owner as string),
    chain: s.chain as ChainKey,
    vault: getAddress(s.vault as string),
    issuedAt: s.issuedAt as number,
    expiresAt: s.expiresAt as number,
    signature: s.signature as Hex,
  };
}

export interface VerifyOwnerSessionOptions {
  /** The vault's owner on its chain, or null when the address is not a vault of Familiar's factory there. */
  readOwner: (chain: ChainKey, vault: Hex) => Promise<Hex | null>;
  /** Milliseconds; default `Date.now()`. */
  now?: number;
}

/**
 * Checks a session header: its times, that the signer is the session's owner, and that the vault's on-chain owner is
 * that address (read last, so a refused session costs no RPC call). Returns the session; throws `OwnerSessionError`.
 * Callers still match the session against the request (the owner in the path, or the chat's chain and vault).
 */
export async function verifyOwnerSession(
  header: string | string[] | null | undefined,
  options: VerifyOwnerSessionOptions,
): Promise<OwnerSession> {
  const signed = decodeOwnerSession(header);
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (signed.expiresAt <= now) throw new OwnerSessionError("expired", "the owner's session expired; sign a new one");
  if (signed.issuedAt > now + OWNER_SESSION_CLOCK_SKEW_SECONDS) {
    throw new OwnerSessionError("not_yet_valid", "the owner's session starts in the future");
  }
  if (signed.expiresAt - signed.issuedAt > OWNER_SESSION_MAX_SECONDS || signed.expiresAt <= signed.issuedAt) {
    throw new OwnerSessionError("too_long", "an owner's session ends after it starts and lasts at most 24 hours");
  }
  const { signature, ...session } = signed;
  const signer = await recoverTypedDataAddress({ ...ownerSessionTypedData(session), signature }).catch(() => null);
  if (!signer || !isAddressEqual(signer, session.owner)) {
    throw new OwnerSessionError("not_owner", "the session is not signed by its owner");
  }
  const owner = await options.readOwner(session.chain, session.vault);
  if (!owner || !isAddressEqual(owner, session.owner)) {
    throw new OwnerSessionError(
      "not_owner",
      `${session.owner} does not own the vault ${session.vault} on ${session.chain}`,
    );
  }
  return session;
}
