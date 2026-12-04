"use client";

import type { ChainKey, Hex } from "@familiar/shared";
import { ownerSessionHeader } from "./owner-session.ts";
import type { WalletState } from "./wallet.tsx";

/**
 * The owner's session header for the chat (DES-828): the one kept for this vault while it has time left (the vault's
 * creation or an earlier chat signed it), or a new one the owner signs once in MetaMask, as the vault's owner on its
 * chain. `onSign` runs just before MetaMask asks. Throws `WalletStep` when MetaMask says no or is on another account.
 * The same header the signature card sends: both go through `ownerSessionHeader`.
 */
export function ownerChatSession(
  wallet: WalletState,
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  onSign?: () => void,
): Promise<string> {
  return ownerSessionHeader(wallet, chain, vault, owner, onSign);
}
