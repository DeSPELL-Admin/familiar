"use client";

import { CHAINS, type ChainKey, chainByChainId, type Hex } from "@familiar/shared";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

/** Minimal EIP-1193 provider (MetaMask injects one as window.ethereum). */
interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

/** Public RPCs MetaMask can add if the user does not have the chain yet. */
const ADD_CHAIN: Record<
  ChainKey,
  { rpcUrls: string[]; nativeCurrency: { name: string; symbol: string; decimals: number } }
> = {
  "unichain-sepolia": {
    rpcUrls: ["https://sepolia.unichain.org"],
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
  "hedera-testnet": {
    rpcUrls: ["https://testnet.hashio.io/api"],
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  },
};

export type WalletStatus = "loading" | "no-wallet" | "disconnected" | "connected";

export interface WalletState {
  status: WalletStatus;
  account: Hex | null;
  chainId: number | null;
  /** Asks the wallet for an account. Resolves the account, or null if the user says no. */
  connect(): Promise<Hex | null>;
  /** Asks the wallet to switch (adding the chain if needed). Resolves false if the user says no. */
  switchChain(chain: ChainKey): Promise<boolean>;
  /** Asks the wallet which account and network it is on right now (React state can lag behind MetaMask). */
  readSession(): Promise<{ account: Hex | null; chainId: number | null }>;
}

const WalletContext = createContext<WalletState | null>(null);

const toHexChainId = (id: number) => `0x${id.toString(16)}`;

function isUserRejection(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === 4001;
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<WalletStatus>("loading");
  const [account, setAccount] = useState<Hex | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);

  useEffect(() => {
    const eth = window.ethereum;
    if (!eth) {
      setStatus("no-wallet");
      return;
    }
    const onAccounts = (...args: unknown[]) => {
      const list = (args[0] as string[] | undefined) ?? [];
      const first = list[0] as Hex | undefined;
      setAccount(first ?? null);
      setStatus(first ? "connected" : "disconnected");
    };
    const onChain = (...args: unknown[]) => setChainId(Number.parseInt(String(args[0]), 16));
    eth.on?.("accountsChanged", onAccounts);
    eth.on?.("chainChanged", onChain);
    // Already authorised accounts come back without a prompt.
    Promise.all([eth.request({ method: "eth_accounts" }), eth.request({ method: "eth_chainId" })])
      .then(([accounts, id]) => {
        onAccounts(accounts);
        onChain(id);
      })
      .catch(() => setStatus("disconnected"));
    return () => {
      eth.removeListener?.("accountsChanged", onAccounts);
      eth.removeListener?.("chainChanged", onChain);
    };
  }, []);

  const connect = useCallback(async () => {
    const eth = window.ethereum;
    if (!eth) {
      window.open("https://metamask.io/download/", "_blank", "noopener");
      return null;
    }
    try {
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      const first = accounts[0] as Hex | undefined;
      setAccount(first ?? null);
      setStatus(first ? "connected" : "disconnected");
      setChainId(Number.parseInt(String(await eth.request({ method: "eth_chainId" })), 16));
      return first ?? null;
    } catch (e) {
      if (isUserRejection(e)) return null;
      throw e;
    }
  }, []);

  const switchChain = useCallback(async (chain: ChainKey) => {
    const eth = window.ethereum;
    if (!eth) return false;
    const target = CHAINS[chain];
    const hexId = toHexChainId(target.chainId);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
    } catch (e) {
      if (isUserRejection(e)) return false;
      // 4902: the wallet does not know this chain yet.
      if (typeof e === "object" && e !== null && (e as { code?: unknown }).code === 4902) {
        try {
          await eth.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: hexId,
                chainName: target.name,
                rpcUrls: ADD_CHAIN[chain].rpcUrls,
                nativeCurrency: ADD_CHAIN[chain].nativeCurrency,
                blockExplorerUrls: [target.explorerUrl],
              },
            ],
          });
        } catch (addError) {
          if (isUserRejection(addError)) return false;
          throw addError;
        }
      } else {
        throw e;
      }
    }
    setChainId(target.chainId);
    return true;
  }, []);

  const readSession = useCallback(async () => {
    const eth = window.ethereum;
    if (!eth) return { account: null, chainId: null };
    const [accounts, id] = await Promise.all([
      eth.request({ method: "eth_accounts" }) as Promise<string[]>,
      eth.request({ method: "eth_chainId" }),
    ]);
    return { account: (accounts[0] as Hex | undefined) ?? null, chainId: Number.parseInt(String(id), 16) };
  }, []);

  const value = useMemo<WalletState>(
    () => ({ status, account, chainId, connect, switchChain, readSession }),
    [status, account, chainId, connect, switchChain, readSession],
  );
  return <WalletContext value={value}>{children}</WalletContext>;
}

export function useWallet(): WalletState {
  const w = useContext(WalletContext);
  if (!w) throw new Error("useWallet needs <WalletProvider>");
  return w;
}

export function shortAddress(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function chainKeyOf(chainId: number | null): ChainKey | null {
  return chainId === null ? null : (chainByChainId(chainId)?.key ?? null);
}
