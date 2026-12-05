"use client";

import { CHAINS, type ChainKey, type Hex, type Tier } from "@familiar/shared";
import { ceilingCall } from "./ceiling-call.ts";
import { ownerOn, receiptOk, sendCall, WalletStep } from "./owner-wallet.ts";
import { explorerTxUrl } from "./raise-signer.ts";
import { reportOwnerTier } from "./signatures.ts";
import type { WalletState } from "./wallet.tsx";

export type CapOutcome =
  /** The cap changed on chain; the note says when a tier it pulled down was not logged. */
  | { status: "set"; txUrl: string; note: string | null }
  /** Sent, and the chain did not show it in time (or MetaMask moved to another network): the explorer link tells. */
  | { status: "sending"; txUrl: string; note: string }
  /** Nothing was sent (MetaMask closed, wrong account or network). */
  | { status: "waiting"; note: string }
  /** The transaction went out and reverted: the cap did not change. */
  | { status: "failed"; txUrl: string; note: string };

/**
 * The owner sets the cap from the Cap sheet: their MetaMask sends the vault's `setTierCeiling` (onlyOwner, so lowering
 * takes the wallet too). A cap below the tier pulls the tier down in the same transaction; that change is reported to
 * the scorer like an owner's `setTier`, so the log shows it. `onSent` fires when the transaction left MetaMask.
 */
export async function setCapWithWallet(
  wallet: WalletState,
  chain: ChainKey,
  vault: Hex,
  owner: Hex,
  to: Tier,
  dropsTier: boolean,
  onSent: (hash: Hex) => void,
  signal?: AbortSignal,
): Promise<CapOutcome> {
  let hash: Hex;
  try {
    const account = await ownerOn(wallet, owner, chain, CHAINS[chain].chainId);
    hash = await sendCall(account, ceilingCall(vault, to));
  } catch (e) {
    const step = e instanceof WalletStep ? e : new WalletStep(e instanceof Error ? e.message : String(e));
    return { status: "waiting", note: step.message };
  }
  onSent(hash);
  return finishCap(chain, vault, hash, dropsTier, signal);
}

/** After the owner's `setTierCeiling` left MetaMask: wait for it, then log a tier it pulled down. */
export async function finishCap(
  chain: ChainKey,
  vault: Hex,
  hash: Hex,
  dropsTier: boolean,
  signal?: AbortSignal,
): Promise<CapOutcome> {
  const txUrl = explorerTxUrl(chain, hash);
  let ok: boolean;
  try {
    ok = await receiptOk(hash, chain, { signal });
  } catch (e) {
    return { status: "sending", txUrl, note: e instanceof Error ? e.message : String(e) };
  }
  if (!ok) return { status: "failed", txUrl, note: "The setTierCeiling transaction reverted; the cap did not change." };
  if (!dropsTier) return { status: "set", txUrl, note: null };
  const logged = await reportOwnerTier(chain, vault, hash);
  if (!logged.ok)
    return { status: "set", txUrl, note: `The tier dropped on chain; the scorer did not log it yet: ${logged.error}` };
  const hcsError = logged.value?.hcsError ?? null;
  return { status: "set", txUrl, note: hcsError ? `The tier dropped on chain; the HCS log failed: ${hcsError}` : null };
}
