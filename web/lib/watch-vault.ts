import { CHAIN_KEYS, type ChainKey, type Hex, isTier, type Tier } from "@familiar/shared";
import { POOLS, type PoolOption } from "./pools.ts";

/**
 * The live demo vaults (DES-879): real vaults on each testnet, copied from `demoVault` in
 * contracts/deployments/<chainId>.json (watch-vault.test.ts checks the copy). Anyone can watch them without a wallet.
 */
export const LIVE_VAULTS: readonly { chain: ChainKey; vault: Hex }[] = [
  { chain: "hedera-testnet", vault: "0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC" },
  { chain: "unichain-sepolia", vault: "0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E" },
];

export interface WatchedVault {
  chain: ChainKey;
  vault: Hex;
  /** Each testnet has one pool, so the chain names it. */
  pool: PoolOption;
}

const PREFIX = "watch:";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The shareable address of a vault anyone can watch, read only: `/vault/<chain>/<address>`. */
export const watchPath = (chain: ChainKey, vault: string): string => `/vault/${chain}/${vault}`;

/** The vault page id of a watched vault. The screens resolve it without a wallet. */
export const watchId = (chain: ChainKey, vault: string): string => `${PREFIX}${chain}:${vault}`;

/** The chain, vault and pool a `/vault/<chain>/<address>` names. Null for an unknown chain or a malformed address. */
export function watchedVault(chain: string, vault: string): WatchedVault | null {
  if (!(CHAIN_KEYS as readonly string[]).includes(chain) || !ADDRESS.test(vault)) return null;
  const pool = POOLS.find((p) => p.chain === chain);
  return pool ? { chain: chain as ChainKey, vault: vault as Hex, pool } : null;
}

/** The watched vault a page id names, or null when the id is a demo or stored vault's. */
export function parseWatchId(id: string): WatchedVault | null {
  if (!id.startsWith(PREFIX)) return null;
  const [chain = "", vault = "", ...rest] = id.slice(PREFIX.length).split(":");
  return rest.length ? null : watchedVault(chain, vault);
}

/**
 * The tier a watched vault is at, from the scorer's view of it (`GET /scorer/vault`), which follows the chain. A vault
 * the scorer does not know starts at Tier 0 with no known cap, as on a fresh vault.
 */
export function watchedTier(body: unknown): { tier: Tier; cap: Tier | null } {
  const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  return { tier: isTier(b.tier) ? b.tier : 0, cap: isTier(b.ceiling) ? b.ceiling : null };
}
