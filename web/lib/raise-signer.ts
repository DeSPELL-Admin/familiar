"use client";

import { CHAINS, type ChainKey, type Hex, type Tier } from "@familiar/shared";
import { ownerOn, receiptOk, sendCall, WalletStep } from "./owner-wallet.ts";
import { raiseTransaction, reportOwnerTier } from "./signatures.ts";
import type { WalletState } from "./wallet.tsx";

/** A transaction on the chain's explorer (HashScan takes `/transaction/`). */
export function explorerTxUrl(chain: ChainKey, hash: Hex): string {
  const base = CHAINS[chain].explorerUrl;
  return chain === "hedera-testnet" ? `${base}/transaction/${hash}` : `${base}/tx/${hash}`;
}

export type RaiseOutcome =
  /** The tier changed on chain; the note says when the scorer or the HCS log did not take it. */
  | { status: "signed"; txUrl: string; note: string | null }
  /** Sent, and the chain did not show it in time: the explorer link tells. */
  | { status: "sending"; txUrl: string; note: string }
  /** Nothing was sent (MetaMask closed, wrong account or network, the scorer refused): the card keeps waiting. */
  | { status: "waiting"; note: string; closed: boolean }
  /** The transaction went out and reverted: the tier did not change. */
  | { status: "failed"; txUrl: string; note: string };

/**
 * The owner raises the tier from the card (DES-829 over DES-828's scorer): the scorer builds the vault's `setTier`
 * (GET /scorer/raise), the owner's MetaMask sends it on the vault's chain, and once it lands the scorer checks it and
 * logs it as the owner's (POST /scorer/owner-tier). `onSent` fires when the transaction left MetaMask; `signal` stops
 * the wait for it (the screen went).
 */
export async function raiseWithWallet(
  wallet: WalletState,
  chain: ChainKey,
  vault: string,
  to: Tier,
  onSent: (hash: Hex) => void,
  signal?: AbortSignal,
): Promise<RaiseOutcome> {
  const tx = await raiseTransaction(chain, vault, to);
  if (!tx.ok) return { status: "waiting", note: `The tier raise could not be prepared: ${tx.error}`, closed: false };
  let hash: Hex;
  try {
    const account = await ownerOn(wallet, tx.value.from, chain, tx.value.chainId);
    hash = await sendCall(account, { to: tx.value.to, data: tx.value.data });
  } catch (e) {
    const step = e instanceof WalletStep ? e : new WalletStep(e instanceof Error ? e.message : String(e));
    return { status: "waiting", note: step.message, closed: step.closed };
  }
  onSent(hash);
  return finishRaise(chain, vault, hash, signal);
}

/**
 * After the owner's `setTier` left MetaMask: wait for it on the chain, then have the scorer check and log it. Also the
 * card's "Check again" when the chain was slow the first time (or MetaMask was on another network).
 */
export async function finishRaise(
  chain: ChainKey,
  vault: string,
  hash: Hex,
  signal?: AbortSignal,
): Promise<RaiseOutcome> {
  const txUrl = explorerTxUrl(chain, hash);
  let ok: boolean;
  try {
    ok = await receiptOk(hash, chain, { signal });
  } catch (e) {
    return { status: "sending", txUrl, note: e instanceof Error ? e.message : String(e) };
  }
  if (!ok) return { status: "failed", txUrl, note: "The setTier transaction reverted; the tier did not change." };
  const logged = await reportOwnerTier(chain, vault, hash);
  if (!logged.ok)
    return { status: "signed", txUrl, note: `Raised on chain; the scorer did not log it: ${logged.error}` };
  const hcsError = logged.value?.hcsError ?? null;
  return { status: "signed", txUrl, note: hcsError ? `Raised on chain; the HCS log failed: ${hcsError}` : null };
}
