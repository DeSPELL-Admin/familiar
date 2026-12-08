"use client";

import { useSyncExternalStore } from "react";
import type { Job, Tier, VaultSummary } from "./api-types.ts";
import type { PoolId } from "./pools.ts";

/**
 * Vaults this browser set up, so the left column lists them. Replaced by reading the owner's vaults from the agent API
 * (sol/agent) once it indexes them.
 */
/** The agent API's VaultSummary, plus what only this browser knows until the API lists the owner's vaults. */
export interface StoredVault extends VaultSummary {
  owner: string;
  poolId: PoolId;
  /** The owner's ceiling per job (the API's JobTier.cap): the faded pips past the current tier. */
  caps: Record<Job, Tier>;
  simulated: boolean;
  createdAt: string;
}

const STORAGE_NAME = "familiar.sol.vaults.v2";
const listeners = new Set<() => void>();
const EMPTY: StoredVault[] = [];
let cache: { raw: string | null; list: StoredVault[] } = { raw: null, list: EMPTY };

const JOB_KEYS: readonly Job[] = ["lp", "rebalance", "hedge", "lst"];

function isTiers(x: unknown): x is Record<Job, Tier> {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  return JOB_KEYS.every((k) => t[k] === 0 || t[k] === 1 || t[k] === 2 || t[k] === 3);
}

/** Keeps only entries with the fields the screens read, so an old or edited entry can't crash a render. */
export function isStoredVault(x: unknown): x is StoredVault {
  if (typeof x !== "object" || x === null) return false;
  const v = x as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.valueUsd === "number" &&
    isTiers(v.tiers) &&
    typeof v.pendingSignatures === "number" &&
    (v.lastMeetingAt === null || typeof v.lastMeetingAt === "string") &&
    typeof v.owner === "string" &&
    (v.poolId === "sol-usdc" || v.poolId === "jup-usdc") &&
    isTiers(v.caps) &&
    typeof v.simulated === "boolean" &&
    typeof v.createdAt === "string"
  );
}

export function parseVaults(raw: string | null): StoredVault[] {
  if (!raw) return EMPTY;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isStoredVault) : EMPTY;
  } catch {
    return EMPTY;
  }
}

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_NAME);
  } catch {
    return null; // storage blocked for this site
  }
}

/** Vaults saved while storage is blocked: kept for this page so the sidebar still lists them. */
let unsaved: StoredVault[] = [];

function all(): StoredVault[] {
  const raw = readRaw();
  if (unsaved.length) {
    const key = `${raw}|${unsaved.map((v) => v.id).join(",")}`;
    if (key !== cache.raw) {
      const stored = parseVaults(raw).filter((v) => !unsaved.some((u) => u.id === v.id));
      cache = { raw: key, list: [...stored, ...unsaved] };
    }
    return cache.list;
  }
  if (raw !== cache.raw) cache = { raw, list: parseVaults(raw) };
  return cache.list;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_NAME) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

export function saveVault(v: StoredVault): void {
  const list = [...all().filter((x) => x.id !== v.id), v];
  try {
    window.localStorage.setItem(STORAGE_NAME, JSON.stringify(list));
  } catch {
    // storage blocked: keep it in memory so it still shows on this page
    unsaved = [...unsaved.filter((x) => x.id !== v.id), v];
  }
  for (const fn of listeners) fn();
}

/** The connected owner's vaults (none while no wallet is connected). */
export function useVaults(owner: string | null): StoredVault[] {
  const list = useSyncExternalStore(subscribe, all, () => EMPTY);
  if (!owner) return EMPTY;
  return list.filter((v) => v.owner === owner);
}
