"use client";

import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import {
  encodeOwnerSession,
  newOwnerSession,
  ownerSessionSignRequest,
  storedOwnerSession,
  storeOwnerSession,
} from "./owner-session.ts";
import { ownerOn, signTypedData } from "./owner-wallet.ts";
import type { TypedDataJson } from "./signatures.ts";
import type { WalletState } from "./wallet.tsx";

/**
 * The owner's session header for the chat (DES-828): the one kept for this vault while it has time left (the vault's
 * creation or an earlier chat signed it), or a new one the owner signs once in MetaMask, as the vault's owner on its
 * chain. `onSign` runs just before MetaMask asks. Throws `WalletStep` when MetaMask says no or is on another account.
 */
export async function ownerChatSession(
  wallet: WalletState,
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  onSign?: () => void,
): Promise<string> {
  const kept = storedOwnerSession(chain, vault, owner);
  if (kept) return encodeOwnerSession(kept);
  onSign?.();
  const account = await ownerOn(wallet, owner, chain, CHAINS[chain].chainId);
  const session = newOwnerSession(account, chain, vault);
  const signature = await signTypedData(account, JSON.parse(ownerSessionSignRequest(session)) as TypedDataJson);
  const signed = { ...session, signature };
  storeOwnerSession(signed);
  return encodeOwnerSession(signed);
}
