"use client";

import { WalletReadyState } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter, PhantomWalletName } from "@solana/wallet-adapter-phantom";
import {
  WalletProvider as AdapterWalletProvider,
  ConnectionProvider,
  useWallet as useAdapterWallet,
  useConnection,
} from "@solana/wallet-adapter-react";
import {
  type Connection,
  clusterApiUrl,
  type PublicKey,
  type Signer,
  type Transaction,
  type VersionedTransaction,
} from "@solana/web3.js";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

/** Solana devnet RPC; NEXT_PUBLIC_SOLANA_RPC overrides the public endpoint (a keyed RPC is not secret in the browser). */
export const ENDPOINT = process.env.NEXT_PUBLIC_SOLANA_RPC || clusterApiUrl("devnet");

export const PHANTOM_DOWNLOAD = "https://phantom.com/download";

/** How long to wait for Phantom to be detected before offering its download page. */
const DETECT_MS = 1500;

/**
 * Phantom through the Solana wallet adapter. Phantom also registers through the Wallet Standard, which the adapter
 * picks up on its own; the explicit adapter covers browsers where only `window.phantom.solana` is there.
 * autoConnect reconnects a wallet chosen before, and connects one the moment it is selected.
 */
export function WalletProvider({ children }: { children: ReactNode }) {
  const wallets = useMemo(() => [new PhantomWalletAdapter()], []);
  return (
    <ConnectionProvider endpoint={ENDPOINT}>
      <AdapterWalletProvider wallets={wallets} autoConnect>
        {children}
      </AdapterWalletProvider>
    </ConnectionProvider>
  );
}

export type WalletStatus = "disconnected" | "connecting" | "connected" | "no-wallet";

export interface PhantomWallet {
  status: WalletStatus;
  /** Base58 address while connected. */
  address: string | null;
  connect(): void;
  disconnect(): void;
  /** The connected account's key, for building transactions. */
  publicKey: PublicKey | null;
  connection: Connection;
  /** Signs in Phantom and sends; Phantom shows its own window. Null while disconnected. */
  sendTransaction:
    | ((tx: Transaction, connection: Connection, options?: { signers?: Signer[] }) => Promise<string>)
    | null;
  /** Signs a message in Phantom (the owner check on writes). Null while disconnected or unsupported. */
  signMessage: ((message: Uint8Array) => Promise<Uint8Array>) | null;
  /**
   * Signs a transaction the agent built without sending it, keeping signatures already on it (a new position's mint
   * key). Null while disconnected or unsupported.
   */
  signTransaction: ((tx: VersionedTransaction) => Promise<VersionedTransaction>) | null;
}

/** The connected Phantom account and a connect that selects Phantom first (or opens its download page). */
export function usePhantom(): PhantomWallet {
  const {
    wallets,
    wallet,
    select,
    connect,
    disconnect,
    publicKey,
    connected,
    connecting,
    sendTransaction,
    signMessage,
    signTransaction,
  } = useAdapterWallet();
  const { connection } = useConnection();
  const phantom = wallets.find((w) => w.adapter.name === PhantomWalletName);
  const ready = phantom?.readyState === WalletReadyState.Installed || phantom?.readyState === WalletReadyState.Loadable;
  // Phantom's injection can land a moment after load. A click before detection settles waits for it: it connects
  // once Phantom shows up, or opens the download page if it never does.
  const [settled, setSettled] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSettled(true), DETECT_MS);
    return () => clearTimeout(t);
  }, []);

  const connectReady = useCallback(() => {
    // Selecting Phantom connects it (autoConnect); when it is already selected, connect directly.
    if (wallet?.adapter.name === PhantomWalletName) connect().catch((e: unknown) => console.error(e));
    else select(PhantomWalletName);
  }, [wallet, connect, select]);

  useEffect(() => {
    if (!pending) return;
    if (ready) {
      setPending(false);
      connectReady();
    } else if (settled) {
      setPending(false);
      window.open(PHANTOM_DOWNLOAD, "_blank", "noopener");
    }
  }, [pending, ready, settled, connectReady]);

  const doConnect = useCallback(() => {
    if (ready) connectReady();
    else if (settled) window.open(PHANTOM_DOWNLOAD, "_blank", "noopener");
    else setPending(true);
  }, [ready, settled, connectReady]);

  const doDisconnect = useCallback(() => {
    disconnect().catch((e: unknown) => console.error(e));
  }, [disconnect]);

  const status: WalletStatus = connected
    ? "connected"
    : connecting
      ? "connecting"
      : pending
        ? "connecting"
        : ready
          ? "disconnected"
          : "no-wallet";
  return {
    status,
    address: connected && publicKey ? publicKey.toBase58() : null,
    connect: doConnect,
    disconnect: doDisconnect,
    publicKey: connected ? publicKey : null,
    connection,
    sendTransaction: connected ? sendTransaction : null,
    signMessage: connected && signMessage ? signMessage : null,
    signTransaction: connected && signTransaction ? signTransaction : null,
  };
}

/** "7xKp…9fQ2" */
export function shortAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
}
