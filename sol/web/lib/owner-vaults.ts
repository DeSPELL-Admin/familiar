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
/** A tier from the agent, 0 unless it is one the column can show (0 to 3), as this browser's list checks it. */
const tierOf = (n: unknown): Tier => (n === 0 || n === 1 || n === 2 || n === 3 ? n : 0);

/** How long the left column waits for the agent's view of one vault before listing it without one. */
const AGENT_WAIT_MS = 4000;

/** One vault the chain shows; `known` when the agent's view filled it in, else it holds placeholders. */
export interface ChainVault {
  vault: StoredVault;
  known: boolean;
  /**
   * When the read that gave its agent values began (absent while `known` is false). An entry kept from an earlier read
   * keeps its own time, so a vault screen's newer read still wins over it (DES-1036).
   */
  at?: number;
}

/** `vault` as the agent's view of it says: name, value, tiers and caps, requests to sign. */
function viewed(vault: StoredVault, v: VaultView): StoredVault {
  const tiers = { ...NO_TIERS };
  const caps = { ...NO_TIERS };
  for (const job of JOBS) {
    const t = v.tiers?.[job];
    if (t) {
      tiers[job] = tierOf(t.tier);
      caps[job] = tierOf(t.cap);
    }
  }
  return {
    ...vault,
    name: v.name ?? vault.name,
    valueUsd: v.valueUsd ?? vault.valueUsd,
    tiers,
    caps,
    pendingSignatures: v.pendingSignatures ?? 0,
  };
}

/** One vault the chain shows, as the left column lists it; the agent's view fills in what it can. */
export function listedVault(
  owner: string,
  pool: PoolOption,
  address: string,
  view: AgentAnswer<VaultView>,
): ChainVault {
  const placeholder: StoredVault = {
    id: address,
    name: `${pool.token0}/${pool.token1}`,
    valueUsd: 0,
    tiers: { ...NO_TIERS },
    pendingSignatures: 0,
    lastMeetingAt: null,
    owner,
    poolId: pool.id,
    caps: { ...NO_TIERS },
    simulated: false,
    createdAt: "",
  };
  return view.state === "ok"
    ? { vault: viewed(placeholder, view.data), known: true }
    : { vault: placeholder, known: false };
}

/**
 * The list with the open vault as its screen last read it from the agent (DES-1036). The left column read each vault
 * once, so after a tier change the vault panel showed the new tier and the left column the old one until a reload.
 * Both now show the same read.
 */
export function withLatestView(list: readonly StoredVault[], latest: VaultView | null | undefined): StoredVault[] {
  if (!latest) return [...list];
  return list.map((v) => (v.id === latest.id ? viewed(v, latest) : v));
}

/** A vault's latest read on its own screen, and when it came in. */
export interface ScreenRead {
  view: VaultView;
  at: number;
}

/**
 * The chain's vaults with each one's latest screen read, where that came in after the read that gave the entry its
 * agent values began: a page change shows the cached entry, or one kept from it, which would otherwise bring the old
 * tier back. An agent answer to a read begun later is newer and wins.
 */
export function chainWithReads(chain: readonly ChainVault[], reads: ReadonlyMap<string, ScreenRead>): ChainVault[] {
  return chain.map((c) => {
    const r = reads.get(c.vault.id);
    return r && !(c.known && c.at !== undefined && c.at > r.at)
      ? { vault: viewed(c.vault, r.view), known: true, at: r.at }
      : c;
  });
}

/** This browser's vaults with each one's latest screen read: what this browser saved when it made one is older. */
export function storedWithReads(stored: readonly StoredVault[], reads: ReadonlyMap<string, ScreenRead>): StoredVault[] {
  return stored.map((v) => {
    const r = reads.get(v.id);
    return r ? viewed(v, r.view) : v;
  });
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

/** A chain read this recent is shown again as it is on a page change, not read again. */
const RECENT_MS = 30_000;
/** What was read for each owner and when, so a page change shows it at once. */
const cache = new Map<string, { vaults: ChainVault[]; at: number }>();
/** Each vault's latest read on its own screen, for the left column on every page (DES-1036). */
const screenReads = new Map<string, ScreenRead>();

/** One owner's read: `found` once the chain answers (agent views not in yet), `full` with them. */
interface Reading {
  found: Promise<ChainVault[]>;
  full: Promise<ChainVault[]>;
}
/** A read still going, per owner: the left column and the start screen share it instead of reading twice. */
const reading = new Map<string, Reading>();

/** The agent's view of one vault, given up after AGENT_WAIT_MS (then the vault is listed without it). */
function agentView(address: string): Promise<AgentAnswer<VaultView>> {
  return getAgent<VaultView>(`/vaults/${encodeURIComponent(address)}`, (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(AGENT_WAIT_MS) }),
  );
}

const NOT_ASKED = async (): Promise<AgentAnswer<VaultView>> => ({ state: "offline" });

/** Reads `owner`'s vaults on chain, or joins the read already going for them. */
function readOwner(owner: string, key: PublicKey, connection: Pick<Connection, "getMultipleAccountsInfo">): Reading {
  const going = reading.get(owner);
  if (going) return going;
  const startedAt = Date.now();
  const listing = existingVaults(connection, key, POOLS);
  const read: Reading = {
    found: listing.then((found) => chainVaults(owner, found, POOLS, NOT_ASKED)),
    full: listing
      .then((found) => chainVaults(owner, found, POOLS, agentView))
      .then((list) => list.map((c) => (c.known ? { ...c, at: startedAt } : c))),
  };
  const done = () => reading.delete(owner);
  read.full.then(done, done);
  reading.set(owner, read);
  return read;
}

/**
 * A fresh read with the agent's values kept from `before` for each vault the agent said nothing about this time (an
 * agent outage doesn't turn values already shown into placeholders).
 */
export function keepKnown(fresh: readonly ChainVault[], before: readonly ChainVault[] | undefined): ChainVault[] {
  const known = new Map((before ?? []).filter((c) => c.known).map((c) => [c.vault.id, c]));
  return fresh.map((c) => (c.known ? c : (known.get(c.vault.id) ?? c)));
}

export interface OwnerVaults {
  vaults: StoredVault[];
  /** The chain read for this owner has answered (or failed): a count shown now is not going to grow from it (the
   * agent's values may still fill in). */
  settled: boolean;
}

/**
 * The owner's vaults for the left column and the start screen: this browser's list at once, merged with the chain's
 * when that read answers. A read that fails keeps this browser's list (as before DES-1026). A vault's own screen reads
 * it again on a timer and after each signature; that read, newer than the left column's, is shown over it (DES-1036).
 */
export function useOwnerVaults(
  owner: string | null,
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  /** The open vault's latest read on its own screen, shown over the left column's older one (DES-1036). */
  latest?: VaultView | null,
): OwnerVaults {
  const stored = useVaults(owner);
  useEffect(() => {
    if (latest) screenReads.set(latest.id, { view: latest, at: Date.now() });
  }, [latest]);
  const [read, setRead] = useState<{ owner: string; vaults: ChainVault[] | null } | null>(null);
  useEffect(() => {
    if (!owner) return;
    const cached = cache.get(owner);
    if (cached && Date.now() - cached.at < RECENT_MS) {
      setRead({ owner, vaults: cached.vaults });
      return;
    }
    let live = true;
    let key: PublicKey;
    try {
      key = new PublicKey(owner);
    } catch {
      setRead({ owner, vaults: null });
      return;
    }
    const r = readOwner(owner, key, connection);
    let full = false;
    // The chain's answer counts the vaults at once (the start screen's greeting); the agent's values follow.
    r.found.then(
      (vaults) => {
        if (live && !full) setRead({ owner, vaults: keepKnown(vaults, cache.get(owner)?.vaults) });
      },
      () => {},
    );
    r.full.then(
      (vaults) => {
        full = true;
        const kept = keepKnown(vaults, cache.get(owner)?.vaults);
        cache.set(owner, { vaults: kept, at: Date.now() });
        if (live) setRead({ owner, vaults: kept });
      },
      (error: unknown) => {
        full = true;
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
  const chain = chainWithReads(fresh?.vaults ?? cache.get(owner)?.vaults ?? [], screenReads);
  const vaults = mergeVaults(chain, storedWithReads(stored, screenReads));
  return { vaults: withLatestView(vaults, latest), settled: fresh !== null };
}
