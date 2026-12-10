import { DEFAULT_ADDRESS, decodeVault } from "@familiar/sol-program";
import { type Connection, PublicKey } from "@solana/web3.js";
import type { PoolId, PoolOption } from "./pools.ts";
import { VAULT_PROGRAM, vaultAddress } from "./vault-tx.ts";

/**
 * The owner's vault on one pool (DES-1022). Its address is the PDA [vault, owner, whirlpool], so a wallet has one vault
 * per pool, and the program has no way to close one: a second "Create vault" there is never possible.
 */
export interface ExistingVault {
  /** The vault account, for its screen (/vaults/<address>). */
  address: string;
  /**
   * True while it holds a position, or when this build can't read it: a new vault can't start on that pool, and the
   * vault's own screen is where to go. False for an empty one (a deposit that was turned down, or everything taken
   * out): the new-vault flow deposits into it, as before.
   */
  open: boolean;
}

export type ExistingVaults = Partial<Record<PoolId, ExistingVault>>;

/** What one account at a vault address is: null unless familiar_vault owns it (lamports sent there make no vault). */
export function vaultStanding(
  address: PublicKey,
  info: { owner: PublicKey; data: Uint8Array } | null,
): ExistingVault | null {
  if (!info?.owner.equals(VAULT_PROGRAM)) return null;
  let open = true;
  try {
    open = decodeVault(info.data).position !== DEFAULT_ADDRESS;
  } catch {
    // Not a layout this build reads: treated as taken, so the flow sends the owner to it instead of failing there.
  }
  return { address: address.toBase58(), open };
}

/** The owner's vault on one pool, or null when there is none (or the pool has no devnet pool). */
export async function vaultOn(
  connection: Pick<Connection, "getAccountInfo">,
  owner: PublicKey,
  pool: PoolOption,
): Promise<ExistingVault | null> {
  if (!pool.devnetPool) return null;
  const vault = vaultAddress(owner, new PublicKey(pool.devnetPool));
  return vaultStanding(vault, await connection.getAccountInfo(vault, "confirmed"));
}

/** The owner's vaults on the pools that have a devnet pool, read in one call; a pool without one is left out. */
export async function existingVaults(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  owner: PublicKey,
  pools: readonly PoolOption[],
): Promise<ExistingVaults> {
  const onDevnet = pools.flatMap((p) =>
    p.devnetPool ? [{ id: p.id, vault: vaultAddress(owner, new PublicKey(p.devnetPool)) }] : [],
  );
  if (onDevnet.length === 0) return {};
  const infos = await connection.getMultipleAccountsInfo(
    onDevnet.map((p) => p.vault),
    "confirmed",
  );
  const found: ExistingVaults = {};
  onDevnet.forEach((p, i) => {
    const standing = vaultStanding(p.vault, infos[i] ?? null);
    if (standing) found[p.id] = standing;
  });
  return found;
}

/** The vaults read for a wallet, with the account they were read for. */
export interface FoundVaults {
  owner: string;
  vaults: ExistingVaults;
}

/**
 * The vaults `found` holds when they were read for `owner`, else none: a read that lands after the wallet changed, or
 * one for another wallet, never shows on this one.
 */
export function vaultsOf(found: FoundVaults | null, owner: string | null): ExistingVaults {
  return owner !== null && found?.owner === owner ? found.vaults : {};
}

/** `found` with `owner`'s vault `address` on `pool` marked as holding a position, keeping what was read for `owner`. */
export function withOpenVault(found: FoundVaults | null, owner: string, pool: PoolId, address: string): FoundVaults {
  return { owner, vaults: { ...vaultsOf(found, owner), [pool]: { address, open: true } } };
}

/**
 * Whether signing reads the pool's vault before anything else: on devnet, for a run that starts at "Create vault" or a
 * wallet other than the one that signed the steps before. A run going on after this wallet's "Create vault" went
 * through doesn't: that vault is the one it just made, still empty.
 */
export function readsVaultFirst(o: {
  simulated: boolean;
  signDone: number;
  signer: string | null;
  owner: string;
}): boolean {
  return !o.simulated && (o.signDone === 0 || o.signer !== o.owner);
}
