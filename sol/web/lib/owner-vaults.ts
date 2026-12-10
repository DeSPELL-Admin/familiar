"use client";

import { type Connection, PublicKey } from "@solana/web3.js";
import { useEffect, useState } from "react";
import { type AgentAnswer, getAgent } from "./agent-api.ts";
import type { Job, Tier, VaultView } from "./api-types.ts";
import { type ExistingVaults, existingVaults } from "./existing-vaults.ts";
import { POOLS, type PoolOption } from "./pools.ts";
import { type StoredVault, useVaults } from "./vault-store.ts";

/**
 * The connected owner's vaults wherever they were made (DES-1026). This browser's list (lib/vault-store.ts) only holds
 * the vaults set up here, so a second browser showed "No vaults yet". A wallet has one vault per pool, at the PDA
 * [vault, owner, whirlpool] (lib/existing-vaults.ts), so one chain read finds them all; the agent API fills in what
 * the left column shows (value, tiers, requests to sign). The chain's vaults come first; this browser's list keeps the
 * ones the chain doesn't show (a simulated vault, or one just made that a lagging node doesn't show yet).
 */

const JOBS: readonly Job[] = ["lp", "rebalance", "hedge", "lst"];
const NO_TIERS: Record<Job, Tier> = { lp: 0, rebalance: 0, hedge: 0, lst: 0 };

/** How long the left column waits for the agent's view of one vault before listing it without one. */
const AGENT_WAIT_MS = 4000;

/** One vault the chain shows; `known` when the agent's view filled it in, else it holds placeholders. */
export interface ChainVault {
  vault: StoredVault;
  known: boolean;
}

/** One vault the chain shows, as the left column lists it; the agent's view fills in what it can. */
export function listedVault(
  owner: string,
  pool: PoolOption,
  address: string,
  view: AgentAnswer<VaultView>,
): ChainVault {
  const v = view.state === "ok" ? view.data : null;
  const tiers = { ...NO_TIERS };
  const caps = { ...NO_TIERS };
  for (const job of JOBS) {
    const t = v?.tiers?.[job];
    if (t) {
      tiers[job] = t.tier;
      caps[job] = t.cap;
    }
  }
  const vault: StoredVault = {
    id: address,
    name: v?.name ?? `${pool.token0}/${pool.token1}`,
    valueUsd: v?.valueUsd ?? 0,
    tiers,
    pendingSignatures: v?.pendingSignatures ?? 0,
    lastMeetingAt: null,
    owner,
    poolId: pool.id,
    caps,
    simulated: false,
    createdAt: "",
  };
  return { vault, known: v !== null };
}

/** The vaults `found` on chain for `owner`, each with its agent view, in the pools' order. */
export async function chainVaults(
  owner: string,
  found: ExistingVaults,
  pools: readonly PoolOption[],
  view: (address: string) => Promise<AgentAnswer<VaultView>>,
): Promise<ChainVault[]> {
  const here = pools.flatMap((p) => {
    const v = found[p.id];
    return v ? [{ pool: p, address: v.address }] : [];
  });
  return Promise.all(here.map(async ({ pool, address }) => listedVault(owner, pool, address, await view(address))));
}

/**
 * The chain's vaults first, then this browser's that the chain didn't show (by address). A chain vault the agent said
 * nothing about keeps what this browser saved for it (name, value, tiers and caps) over the placeholders.
 */
export function mergeVaults(chain: readonly ChainVault[], stored: readonly StoredVault[]): StoredVault[] {
  const saved = new Map(stored.map((v) => [v.id, v]));
  const listed = chain.map((c) => (c.known ? c.vault : (saved.get(c.vault.id) ?? c.vault)));
  const seen = new Set(listed.map((v) => v.id));
  return [...listed, ...stored.filter((v) => !seen.has(v.id))];
}

/** What was read on chain, per owner, so a page change shows it at once (read again in the background). */
const cache = new Map<string, ChainVault[]>();
/** A read still going, per owner: the left column and the start screen share it instead of reading twice. */
const reading = new Map<string, Promise<ChainVault[]>>();

/** The agent's view of one vault, given up after AGENT_WAIT_MS (then the vault is listed without it). */
function agentView(address: string): Promise<AgentAnswer<VaultView>> {
  return getAgent<VaultView>(`/vaults/${encodeURIComponent(address)}`, (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(AGENT_WAIT_MS) }),
  );
}

/** Reads `owner`'s vaults on chain, or joins the read already going for them. */
function readOwner(owner: string, key: PublicKey, connection: Pick<Connection, "getMultipleAccountsInfo">) {
  const going = reading.get(owner);
  if (going) return going;
  const read = existingVaults(connection, key, POOLS)
    .then((found) => chainVaults(owner, found, POOLS, agentView))
    .finally(() => reading.delete(owner));
  reading.set(owner, read);
  return read;
}

export interface OwnerVaults {
  vaults: StoredVault[];
  /** The chain read for this owner has answered (or failed): a count shown now is not going to grow from it. */
  settled: boolean;
}

/**
 * The owner's vaults for the left column and the start screen: this browser's list at once, merged with the chain's
 * when that read answers. A read that fails keeps this browser's list (as before DES-1026).
 */
export function useOwnerVaults(
  owner: string | null,
  connection: Pick<Connection, "getMultipleAccountsInfo">,
): OwnerVaults {
  const stored = useVaults(owner);
  const [read, setRead] = useState<{ owner: string; vaults: ChainVault[] | null } | null>(null);
  useEffect(() => {
    if (!owner) return;
    let live = true;
    let key: PublicKey;
    try {
      key = new PublicKey(owner);
    } catch {
      setRead({ owner, vaults: null });
      return;
    }
    readOwner(owner, key, connection).then(
      (vaults) => {
        cache.set(owner, vaults);
        if (live) setRead({ owner, vaults });
      },
      (error: unknown) => {
        console.warn("Couldn't read the wallet's vaults", error);
        if (live) setRead({ owner, vaults: null });
      },
    );
    return () => {
      live = false;
    };
  }, [owner, connection]);
  if (!owner) return { vaults: stored, settled: true };
  const fresh = read?.owner === owner ? read : null;
  const chain = fresh?.vaults ?? cache.get(owner) ?? [];
  return { vaults: mergeVaults(chain, stored), settled: fresh !== null };
}
