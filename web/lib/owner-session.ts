import {
  CHAINS,
  type ChainKey,
  encodeOwnerSession,
  type Hex,
  newOwnerSession,
  type OwnerSession,
  ownerSessionTypedData,
  type SignedOwnerSession,
} from "@familiar/shared";
import type { WalletState } from "./wallet.tsx";

/**
 * The vault owner's session (DES-826, shared by the chat and the ERC-8004 registration): one EIP-712 signature per
 * vault, good for up to 24 hours, sent as the `x-familiar-session` header. The shape lives in @familiar/shared; this
 * module re-exports what the web uses and adds the browser parts (MetaMask's sign request, the session kept per vault).
 */
export {
  encodeOwnerSession,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  OWNER_SESSION_MAX_SECONDS,
  OWNER_SESSION_TYPES,
  type OwnerSession,
  ownerSessionTypedData,
  type SignedOwnerSession,
} from "@familiar/shared";

/* ── Web only: eth_signTypedData_v4 input, and the session kept per vault ── */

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
  if (!s || typeof s.signature !== "string" || typeof s.expiresAt !== "number" || typeof s.owner !== "string") {
    return null;
  }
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

/**
 * The owner's session for the vault: the stored one while it has time left, otherwise a new one that `sign` signs
 * (then stored). `sign` throws to stop, e.g. when MetaMask is closed.
 */
export async function ownerSession(
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  sign: (session: OwnerSession) => Promise<Hex>,
  now: () => number = Date.now,
): Promise<SignedOwnerSession> {
  const kept = storedOwnerSession(chain, vault, owner, now());
  if (kept) return kept;
  const session = newOwnerSession(owner, chain, vault, now());
  const signed = { ...session, signature: await sign(session) };
  storeOwnerSession(signed, now());
  return signed;
}

/**
 * The `x-familiar-session` header value for a request about the owner's vault (chat, signature card): the stored session,
 * or MetaMask signs a new one as the owner on the vault's chain. `onSign` runs just before MetaMask is asked (to connect,
 * switch network or sign).
 * A refusal is owner-wallet's `WalletStep` (`closed` when the owner closed MetaMask).
 */
export async function ownerSessionHeader(
  wallet: WalletState,
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  onSign?: () => void,
): Promise<string> {
  const signed = await ownerSession(chain, vault, owner, async (session) => {
    // Loaded here so this module stays free of React and loads in node tests.
    const { ownerOn, signTypedData } = await import("./owner-wallet.ts");
    onSign?.();
    const account = await ownerOn(wallet, owner, chain, CHAINS[chain].chainId);
    return signTypedData(account, JSON.parse(ownerSessionSignRequest(session)));
  });
  return encodeOwnerSession(signed);
}
