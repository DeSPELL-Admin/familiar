"use client";

import { PublicKey } from "@solana/web3.js";
import { useEffect, useState } from "react";
import { agentAddress } from "./devnet-vault-client.ts";
import type { PoolOption } from "./pools.ts";
import { programDeployed, readDecimals, readWhirlpool } from "./vault-tx.ts";
import type { PhantomWallet } from "./wallet.tsx";

/**
 * Whether the new-vault flow sends real devnet transactions: the vault program is deployed on the RPC's cluster and
 * the agent key is configured. Otherwise signing stays simulated (the app's own Phantom-style window, "Simulated").
 */
export type ProgramMode = "checking" | "devnet" | "simulated";

export function useVaultProgram(
  wallet: PhantomWallet,
  agentKey: string | null,
): { mode: ProgramMode; reason: string | null } {
  const [deployed, setDeployed] = useState<boolean | null>(null);
  const agent = agentAddress(agentKey);
  useEffect(() => {
    let live = true;
    programDeployed(wallet.connection).then((ok) => {
      if (live) setDeployed(ok);
    });
    return () => {
      live = false;
    };
  }, [wallet.connection]);
  if (deployed === null) return { mode: "checking", reason: null };
  if (!deployed) return { mode: "simulated", reason: "The vault program isn’t on this cluster, so nothing is sent." };
  if (!agent) return { mode: "simulated", reason: "No agent key is set on this site, so nothing is sent." };
  return { mode: "devnet", reason: null };
}

/** The devnet pool's own price (token1 per token0), read from its Whirlpool account; null while unknown. */
export async function readPoolPrice(wallet: PhantomWallet, pool: PoolOption): Promise<number | null> {
  if (!pool.devnetPool) return null;
  try {
    const w = await readWhirlpool(wallet.connection, new PublicKey(pool.devnetPool));
    const [da, db] = await readDecimals(wallet.connection, [w.mintA, w.mintB]);
    const sqrt = Number(w.sqrtPriceX64) / 2 ** 64;
    return sqrt * sqrt * 10 ** ((da ?? 0) - (db ?? 0));
  } catch {
    return null;
  }
}
