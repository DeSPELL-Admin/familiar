"use client";

import { useSyncExternalStore } from "react";
import type { Amounts } from "./deposit.ts";
import type { PoolOption, PresetId } from "./pools.ts";
import type { PriceRange } from "./range.ts";
import { type AgentDirectory, type CreatedVault, memoryAgentDirectory } from "./vault-client.ts";

/**
 * Vaults this browser created, so the sidebar and the vault page can show them.
 * Replaced by reading the user's vaults from the server once it indexes them.
 */
export interface StoredVault extends CreatedVault {
  poolId: PoolOption["id"];
  owner: string;
  range: PriceRange;
  amounts: Amounts;
  /** Quote per base when the vault opened (the live price may differ from the pool's sample one). */
  price?: number;
  preset: PresetId;
  /** The tier the vault was made with (the vault page's "we start at Tier n"). */
  tier: number;
  /** The tier the vault page last saw in the council's log (the owner and the scorer change it), when it has seen one. */
  tierSeen?: number;
  simulated: boolean;
  createdAt: string;
}

const KEY = "familiar.vaults.v1";
const listeners = new Set<() => void>();
const EMPTY: StoredVault[] = [];
let cache: { raw: string | null; list: StoredVault[] } = { raw: null, list: EMPTY };

/** Keeps only entries that have the fields the screens read, so an old or edited entry can't crash a render. */
export function isStoredVault(x: unknown): x is StoredVault {
  if (!isObject(x)) return false;
  const { range, agent, amounts } = x;
  return (
    typeof x.id === "string" &&
    isHex(x.owner) &&
    isHex(x.vault) &&
    isHex(x.depositTx) &&
    (x.chain === "unichain-sepolia" || x.chain === "hedera-testnet") &&
    (x.poolId === "eth-usdc" || x.poolId === "hbar-usdc") &&
    typeof x.preset === "number" &&
    [0, 1, 2, 3].includes(x.preset) &&
    typeof x.tier === "number" &&
    typeof x.simulated === "boolean" &&
    typeof x.createdAt === "string" &&
    Array.isArray(amounts) &&
    amounts.length === 2 &&
    amounts.every(isNumber) &&
    (x.price === undefined || (isNumber(x.price) && x.price > 0)) &&
    isObject(range) &&
    isNumber(range.lo) &&
    isNumber(range.hi) &&
    isObject(agent) &&
    isHex(agent.address) &&
    (agent.agentId === null || isNumber(agent.agentId)) &&
    Array.isArray(agent.registrations) &&
    agent.registrations.every((r) => isObject(r) && typeof r.chain === "string" && isHex(r.txHash))
  );
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null;
}
function isNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}
function isHex(x: unknown): x is string {
  return typeof x === "string" && /^0x[0-9a-fA-F]+$/.test(x);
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

/**
 * Changes fields of a vault already remembered, keeping its place in the list (saveVault puts it first). Returns false
 * when the vault is not remembered or storage is blocked.
 */
export function patchVault(id: string, patch: Partial<Pick<StoredVault, "tierSeen" | "preset">>): boolean {
  const list = read();
  const at = list.findIndex((x) => x.id === id);
  const old = list[at];
  if (!old) return false;
  const next = { ...old, ...patch };
  if (next.tierSeen === old.tierSeen && next.preset === old.preset) return true;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(list.map((x, i) => (i === at ? next : x))));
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

/**
 * Agent identities from the vaults saved in this browser: a user's second vault reuses their identity.
 * Identities made this session are also kept in memory, in case saving to the browser fails.
 */
export function browserAgentDirectory(firstId = 12): AgentDirectory {
  const mem = memoryAgentDirectory(firstId);
  return {
    find: (owner) => read().find((v) => v.owner.toLowerCase() === owner.toLowerCase())?.agent ?? mem.find(owner),
    nextId: () => Math.max(mem.nextId(), ...read().map((v) => (v.agent.agentId ?? -1) + 1)),
    remember: (owner, agent) => mem.remember(owner, agent),
  };
}
