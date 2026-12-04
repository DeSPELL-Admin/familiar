"use client";

import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import type { TypedDataJson } from "./signatures.ts";
import { shortAddress, type WalletState } from "./wallet.tsx";

/**
 * The owner's wallet steps on the signature card (DES-829): be the vault's owner on the request's chain, then sign the
 * move's EIP-712 data or send the `setTier` transaction. Every refusal is a `WalletStep` with the line the card shows;
 * `closed` marks the owner closing MetaMask, which leaves the card waiting.
 */
export class WalletStep extends Error {
  readonly closed: boolean;

  constructor(message: string, closed = false) {
    super(message);
    this.closed = closed;
  }
}

const CLOSED = "MetaMask was closed; nothing was signed or sent.";

function provider() {
  const eth = typeof window === "undefined" ? undefined : window.ethereum;
  if (!eth) throw new WalletStep("MetaMask is not in this browser.");
  return eth;
}

function rejected(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === 4001;
}

function walletError(e: unknown): WalletStep {
  if (e instanceof WalletStep) return e;
  if (rejected(e)) return new WalletStep(CLOSED, true);
  const message =
    typeof e === "object" && e !== null && "message" in e ? String((e as { message: unknown }).message) : "";
  return new WalletStep(`MetaMask answered with an error${message ? `: ${message.split("\n")[0]}` : ""}.`);
}

/** The connected account when it is `owner` and MetaMask is on `chain` (asking to switch first). */
export async function ownerOn(wallet: WalletState, owner: Hex, chain: ChainKey, chainId: number): Promise<Hex> {
  provider();
  try {
    const account = wallet.status === "connected" ? wallet.account : await wallet.connect();
    if (!account) throw new WalletStep(CLOSED, true);
    let session = await wallet.readSession();
    if (!session.account || session.account.toLowerCase() !== owner.toLowerCase()) {
      throw new WalletStep(`Switch MetaMask to the vault owner's account ${shortAddress(owner)}.`);
    }
    if (session.chainId !== chainId) {
      const switched = await wallet.switchChain(chain);
      // A chain MetaMask doesn't know yet is added (MetaMask then offers to switch to it).
      if (switched === "rejected" || (switched === "missing" && !(await wallet.addChain(chain)))) {
        throw new WalletStep("MetaMask stayed on another network.", true);
      }
      session = await wallet.readSession();
    }
    if (session.chainId !== chainId) {
      throw new WalletStep(`MetaMask is not on ${CHAINS[chain].name} (chain id ${chainId}).`);
    }
    // Switching networks can bring another account forward in MetaMask: check the owner again.
    if (!session.account || session.account.toLowerCase() !== owner.toLowerCase()) {
      throw new WalletStep(`Switch MetaMask to the vault owner's account ${shortAddress(owner)}.`);
    }
    return session.account;
  } catch (e) {
    throw walletError(e);
  }
}

/** MetaMask's `eth_signTypedData_v4` of the move the owner approves. */
export async function signTypedData(account: Hex, typedData: TypedDataJson): Promise<Hex> {
  try {
    const signature = await provider().request({
      method: "eth_signTypedData_v4",
      params: [account, JSON.stringify(typedData)],
    });
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      throw new WalletStep("MetaMask did not return a signature.");
    }
    return signature as Hex;
  } catch (e) {
    throw walletError(e);
  }
}

/** Sends a call from the owner's account; resolves its hash once MetaMask sent it. */
export async function sendCall(account: Hex, call: { to: Hex; data: Hex }): Promise<Hex> {
  try {
    const hash = await provider().request({
      method: "eth_sendTransaction",
      params: [{ from: account, to: call.to, data: call.data, value: "0x0" }],
    });
    if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new WalletStep("MetaMask did not return a transaction hash.");
    }
    return hash as Hex;
  } catch (e) {
    throw walletError(e);
  }
}

/**
 * Waits for the transaction's receipt through MetaMask's own RPC: true when it succeeded, false when it reverted. Stops
 * when MetaMask is on another network than `chain` (its RPC would never show the transaction) or `signal` aborts.
 */
export async function receiptOk(
  hash: Hex,
  chain: ChainKey,
  {
    signal,
    timeoutMs = 180_000,
    everyMs = 1500,
  }: { signal?: AbortSignal | undefined; timeoutMs?: number; everyMs?: number } = {},
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new WalletStep("Stopped looking for the transaction.");
    const on = await provider()
      .request({ method: "eth_chainId" })
      .then((id) => Number.parseInt(String(id), 16))
      .catch(() => null);
    if (on !== null && on !== CHAINS[chain].chainId) {
      throw new WalletStep(`MetaMask is on another network. Switch it to ${CHAINS[chain].name} and check again.`);
    }
    const receipt = (await provider()
      .request({ method: "eth_getTransactionReceipt", params: [hash] })
      .catch(() => null)) as { status?: unknown } | null;
    if (receipt && typeof receipt.status === "string") return receipt.status === "0x1";
    if (Date.now() > end) throw new WalletStep("The chain did not show the transaction in 3 minutes.");
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
