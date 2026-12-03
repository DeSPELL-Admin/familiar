"use client";

import { type ChainKey, isTier } from "@familiar/shared";
import { useSyncExternalStore } from "react";
import type { LocalTierChange } from "./council-log.ts";

/**
 * Where an owner's tier change goes. The real port sends a lower straight to the vault and a raise as a signed
 * request (DES-828 scorer API · DES-829 signature flow) and the server logs it to HCS with `by: "owner"`. Until those
 * exist this port keeps the change in this browser and says so on screen (`simulated`).
 */
export interface TierPort {
  readonly simulated: boolean;
  apply(change: LocalTierChange): Promise<void>;
}

const KEY = "familiar.tier-changes.v1";
const listeners = new Set<() => void>();
const EMPTY: LocalTierChange[] = [];
let cache: { raw: string | null; list: LocalTierChange[] } = { raw: null, list: EMPTY };
/** Changes kept in memory when storage is off (private window), so they still show until the page reloads. */
let memoryOnly: LocalTierChange[] = EMPTY;

export function isLocalTierChange(x: unknown): x is LocalTierChange {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (
    (c.chain === "unichain-sepolia" || c.chain === "hedera-testnet") &&
    typeof c.vault === "string" &&
    isTier(c.from) &&
    isTier(c.to) &&
    typeof c.signed === "boolean" &&
    typeof c.at === "string" &&
    !Number.isNaN(Date.parse(c.at))
  );
}

function readAll(): LocalTierChange[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    return memoryOnly;
  }
  if (raw === cache.raw) return cache.list;
  let list: LocalTierChange[] = EMPTY;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter(isLocalTierChange);
  } catch {
    list = EMPTY;
  }
  cache = { raw, list };
  return list;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

const sameVault = (c: LocalTierChange, chain: ChainKey, vault: string) =>
  c.chain === chain && c.vault.toLowerCase() === vault.toLowerCase();

/** This vault's local tier changes, oldest first. */
export function useLocalTierChanges(chain: ChainKey, vault: string): LocalTierChange[] {
  const all = useSyncExternalStore(subscribe, readAll, () => EMPTY);
  return all.filter((c) => sameVault(c, chain, vault));
}

/** The browser-only port. */
export const localTierPort: TierPort = {
  simulated: true,
  async apply(change) {
    const next = [...readAll(), change];
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      memoryOnly = next;
    }
    for (const fn of listeners) fn();
  },
};
