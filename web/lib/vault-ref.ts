"use client";

import { type ChainKey, isTier, type Tier } from "@familiar/shared";
import { useEffect, useState } from "react";
import { type PoolOption, poolById } from "./pools.ts";
import { type StoredVault, useVaults, useVaultsReady } from "./vault-store.ts";
import { useWallet } from "./wallet.tsx";
import { parseWatchId, type WatchedVault, watchedTier, watchPath } from "./watch-vault.ts";

/** What the council screen and the track record need to know about the vault they show. */
export interface VaultRef {
  id: string;
  chain: ChainKey;
  vault: string;
  pool: PoolOption;
  /** A vault whose log is the HCS demo entries (DES-820), open to anyone; tier changes stay in this browser. */
  demo: boolean;
  /**
   * A vault on chain opened from its shareable address (`/vault/<chain>/<address>`, DES-879): anyone reads its
   * meetings and track record, and nothing on the page acts for its owner.
   */
  watch: boolean;
  /** Where the vault's pages live: the council at this path, the track record at `<path>/ledger`. */
  path: string;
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
    watch: false,
    path: `/vaults/${id}`,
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

/** A watched vault's tier from the scorer, read once per vault. Null until the answer (or the failure) is in. */
function useWatchedTier(watched: WatchedVault | null): { tier: Tier; cap: Tier | null } | null {
  const chain = watched?.chain ?? null;
  const vault = watched?.vault ?? null;
  const key = chain && vault ? `${chain}:${vault}` : null;
  const [read, setRead] = useState<{ key: string; tier: Tier; cap: Tier | null } | null>(null);
  useEffect(() => {
    if (!chain || !vault) return;
    let stop = false;
    fetch(`/api/scorer/vault?${new URLSearchParams({ chain, vault })}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((body: unknown) => {
        if (!stop) setRead({ key: `${chain}:${vault}`, ...watchedTier(body) });
      });
    return () => {
      stop = true;
    };
  }, [chain, vault]);
  return read && read.key === key ? read : null;
}

/** A watched vault's reference: read only, at its shareable address, at the tier the scorer has for it. */
function watchVaultRef(id: string, w: WatchedVault, tier: { tier: Tier; cap: Tier | null }): VaultRef {
  return {
    id,
    chain: w.chain,
    vault: w.vault,
    pool: w.pool,
    demo: false,
    watch: true,
    path: watchPath(w.chain, w.vault),
    startTier: tier.tier,
    cap: tier.cap,
    stored: null,
  };
}

/**
 * Resolves a vault page id: a watched vault (no wallet needed), a demo vault, or one the connected wallet made in this
 * browser.
 */
export function useVaultRef(id: string): VaultRefState {
  const ready = useVaultsReady();
  const wallet = useWallet();
  const owner = wallet.status === "connected" ? wallet.account : null;
  const mine = useVaults(owner ?? "");
  const watched = parseWatchId(id);
  const watchedTier = useWatchedTier(watched);
  if (watched)
    return watchedTier ? { status: "ready", ref: watchVaultRef(id, watched, watchedTier) } : { status: "loading" };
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
      watch: false,
      path: `/vaults/${id}`,
      startTier: isTier(stored.tier) ? stored.tier : 0,
      cap: stored.preset,
      stored,
    },
  };
}
