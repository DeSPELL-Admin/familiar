import {
  CHAINS,
  type ChainKey,
  decodeOwnerSession,
  encodeOwnerSession,
  type Hex,
  newOwnerSession,
  OWNER_SESSION_CLOCK_SKEW_SECONDS,
  OWNER_SESSION_MAX_SECONDS,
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

/** Everything stored, by key; anything that is not an object of entries reads as empty. */
function readAll(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {}; // no window (server render), storage blocked, or not JSON
  }
}

function writeAll(all: Record<string, unknown>): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // storage blocked or full: signing again next time is the only cost
  }
}

/** A stored entry the server could accept: the header's own checks (shared) and a start before an end ≤ 24 h later. */
function wellFormed(x: unknown): SignedOwnerSession | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  try {
    const s = decodeOwnerSession(encodeOwnerSession(x as SignedOwnerSession));
    return s.expiresAt > s.issuedAt && s.expiresAt - s.issuedAt <= OWNER_SESSION_MAX_SECONDS ? s : null;
  } catch {
    return null;
  }
}

/**
 * The stored session for this vault on this chain and this owner while it has more than a few minutes left; otherwise
 * null. An entry that is edited, broken or for anything else is ignored, never sent.
 */
export function storedOwnerSession(
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  nowMs = Date.now(),
): SignedOwnerSession | null {
  const s = wellFormed(readAll()[keyOf(chain, vault)]);
  if (!s) return null;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (s.chain !== chain || !same(s.vault, vault) || !same(s.owner, owner)) return null;
  const now = nowMs / 1000;
  if (s.issuedAt > now + OWNER_SESSION_CLOCK_SKEW_SECONDS) return null;
  return s.expiresAt - RENEW_MARGIN_S > now ? s : null;
}

/** Keeps the session for its vault, dropping entries that ended or are broken (best effort, see writeAll). */
export function storeOwnerSession(s: SignedOwnerSession, nowMs = Date.now()): void {
  const all = readAll();
  for (const [k, v] of Object.entries(all)) {
    const kept = wellFormed(v);
    if (!kept || !(kept.expiresAt > nowMs / 1000)) delete all[k];
  }
  all[keyOf(s.chain, s.vault)] = s;
  writeAll(all);
}

/** Forgets the vault's session, e.g. after the server refused it (401/403), so the next request signs a new one. */
export function clearOwnerSession(chain: ChainKey, vault: Hex): void {
  const all = readAll();
  if (!(keyOf(chain, vault) in all)) return;
  delete all[keyOf(chain, vault)];
  writeAll(all);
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
