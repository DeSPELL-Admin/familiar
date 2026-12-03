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

/** Keeps only entries that have the fields the screens read, so an old or edited entry can't crash a render. */
export function isStoredVault(x: unknown): x is StoredVault {
  if (typeof x !== "object" || x === null) return false;
  const v = x as Record<string, unknown>;
  const range = v.range as Record<string, unknown> | null;
  return (
    typeof v.id === "string" &&
    typeof v.owner === "string" &&
    (v.poolId === "eth-usdc" || v.poolId === "hbar-usdc") &&
    typeof v.preset === "number" &&
    [0, 1, 2, 3].includes(v.preset) &&
    typeof v.tier === "number" &&
    Array.isArray(v.amounts) &&
    v.amounts.length === 2 &&
    typeof range === "object" &&
    range !== null &&
    typeof range.lo === "number" &&
    typeof range.hi === "number" &&
    typeof v.agent === "object" &&
    v.agent !== null
  );
}

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null; // storage blocked for this site
  }
}

function read(): StoredVault[] {
  const raw = readRaw();
  if (raw === cache.raw) return cache.list;
  let list: StoredVault[] = EMPTY;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter(isStoredVault);
  } catch {
    list = EMPTY;
  }
  cache = { raw, list };
  return list;
}

/** Remembers the vault in this browser. Returns false if storage is blocked or full (the vault still exists). */
export function saveVault(v: StoredVault): boolean {
  const next = [v, ...read().filter((x) => x.id !== v.id)];
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  for (const l of listeners) l();
  return true;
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

const noop = () => () => {};

/** False during server render and hydration, true once the browser's saved vaults can be read. */
export function useVaultsReady(): boolean {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}

/** Vaults owned by `owner` (all vaults when owner is null). Empty during server render. */
export function useVaults(owner: string | null): StoredVault[] {
  const all = useSyncExternalStore(subscribe, read, () => EMPTY);
  if (!owner) return all;
  return all.filter((v) => v.owner.toLowerCase() === owner.toLowerCase());
}
