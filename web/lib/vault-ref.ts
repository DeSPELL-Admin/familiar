"use client";

import { type ChainKey, isTier, type Tier } from "@familiar/shared";
import { type PoolOption, poolById } from "./pools.ts";
import { type StoredVault, useVaults, useVaultsReady } from "./vault-store.ts";
import { useWallet } from "./wallet.tsx";

/** What the council screen and the track record need to know about the vault they show. */
export interface VaultRef {
  id: string;
  chain: ChainKey;
  vault: string;
  pool: PoolOption;
  /** A vault whose log is the HCS demo entries (DES-820), open to anyone; tier changes stay in this browser. */
  demo: boolean;
  /** The tier before anything is logged. */
  startTier: Tier;
  /** Highest tier the record climbs to on its own (the preset), when known before the first meeting. */
  cap: Tier | null;
  stored: StoredVault | null;
}

/**
 * The demo vault the HCS demo entries were written for (DES-820: one council decision per chain, two tier changes on
 * Unichain). Its records are real topic messages; the meetings in them ran on the council's demo scenarios.
 */
export const DEMO_VAULT_ADDRESS = "0x000000000000000000000000000000000000fa01";

export const DEMO_VAULTS: readonly { id: string; chain: ChainKey; poolId: PoolOption["id"] }[] = [
  { id: "demo-eth", chain: "unichain-sepolia", poolId: "eth-usdc" },
  { id: "demo-hbar", chain: "hedera-testnet", poolId: "hbar-usdc" },
];

export function demoVaultRef(id: string): VaultRef | null {
  const demo = DEMO_VAULTS.find((d) => d.id === id);
  const pool = demo ? poolById(demo.poolId) : undefined;
  if (!demo || !pool) return null;
  return {
    id,
    chain: demo.chain,
    vault: DEMO_VAULT_ADDRESS,
    pool,
    demo: true,
    startTier: 0,
    cap: null,
    stored: null,
  };
}

export type VaultRefState =
  | { status: "loading" }
  | { status: "no-wallet" }
  | { status: "missing"; owner: string }
  | { status: "ready"; ref: VaultRef };

/** Resolves a vault page id: a demo vault, or one the connected wallet made in this browser. */
export function useVaultRef(id: string): VaultRefState {
  const ready = useVaultsReady();
  const wallet = useWallet();
  const owner = wallet.status === "connected" ? wallet.account : null;
  const mine = useVaults(owner ?? "");
  const demo = demoVaultRef(id);
  if (demo) return { status: "ready", ref: demo };
  if (!ready || wallet.status === "loading") return { status: "loading" };
  if (!owner) return { status: "no-wallet" };
  const stored = mine.find((v) => v.id === id);
  const pool = stored ? poolById(stored.poolId) : undefined;
  if (!stored || !pool) return { status: "missing", owner };
  return {
    status: "ready",
    ref: {
      id,
      chain: stored.chain,
      vault: stored.vault,
      pool,
      demo: false,
      startTier: isTier(stored.tier) ? stored.tier : 0,
      cap: stored.preset,
      stored,
    },
  };
}
