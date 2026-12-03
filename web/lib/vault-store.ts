"use client";

import { useSyncExternalStore } from "react";
import type { Amounts } from "./deposit.ts";
import type { PoolOption, PresetId } from "./pools.ts";
import type { PriceRange } from "./range.ts";
import type { CreatedVault } from "./vault-client.ts";

/**
 * Vaults this browser created, so the sidebar and the vault page can show them.
 * Replaced by reading the user's vaults from the server once it indexes them.
 */
export interface StoredVault extends CreatedVault {
  poolId: PoolOption["id"];
  owner: string;
  range: PriceRange;
  amounts: Amounts;
  preset: PresetId;
  tier: number;
  simulated: boolean;
  createdAt: string;
}

const KEY = "familiar.vaults.v1";
const listeners = new Set<() => void>();
const EMPTY: StoredVault[] = [];
let cache: { raw: string | null; list: StoredVault[] } = { raw: null, list: EMPTY };

function read(): StoredVault[] {
  const raw = window.localStorage.getItem(KEY);
  if (raw === cache.raw) return cache.list;
  let list: StoredVault[] = EMPTY;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed as StoredVault[];
  } catch {
    list = EMPTY;
  }
  cache = { raw, list };
  return list;
}

export function saveVault(v: StoredVault): void {
  const next = [v, ...read().filter((x) => x.id !== v.id)];
  window.localStorage.setItem(KEY, JSON.stringify(next));
  for (const l of listeners) l();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) cb();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** Vaults owned by `owner` (all vaults when owner is null). Empty during server render. */
export function useVaults(owner: string | null): StoredVault[] {
  const all = useSyncExternalStore(subscribe, read, () => EMPTY);
  if (!owner) return all;
  return all.filter((v) => v.owner.toLowerCase() === owner.toLowerCase());
}
