"use client";

import type { Hex } from "@familiar/shared";
import { useEffect, useState } from "react";
import { DEPLOYMENTS } from "./onchain.ts";
import { publicRead } from "./owner-liquidity.ts";
import type { PoolOption } from "./pools.ts";
import type { StoredVault } from "./vault-store.ts";
import { readVaultTier } from "./vault-tier.ts";

/** How often the list reads the tiers again. */
const REFRESH_MS = 60_000;

/**
 * The chain's tier of each vault on chain in the list, by vault id: read on open, again every minute and whenever the
 * kept tier changes (the vault page saw a new one). Vaults made in simulation and failed reads have no entry.
 */
export function useChainTiers(vaults: readonly StoredVault[]): Record<string, number> {
  const [tiers, setTiers] = useState<Record<string, number>>({});
  const [tick, setTick] = useState(0);
  // The list is a new array on every render: the reads follow what is in it, not its identity.
  const key = vaults
    .filter((v) => !v.simulated)
    .map((v) => [v.id, v.vault, v.poolId, v.tierSeen ?? v.tier].join("|"))
    .join(",");
  useEffect(() => {
    if (!key) return;
    const id = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, [key]);
  useEffect(() => {
    let live = true;
    void tick;
    for (const row of key ? key.split(",") : []) {
      const [id, vault, poolId] = row.split("|") as [string, Hex, PoolOption["id"]];
      readVaultTier(vault, publicRead(DEPLOYMENTS[poolId]))
        .then((tier) => {
          if (live) setTiers((xs) => (xs[id] === tier ? xs : { ...xs, [id]: tier }));
        })
        .catch(() => {
          // An RPC that did not answer: the list keeps what it showed.
        });
    }
    return () => {
      live = false;
    };
  }, [key, tick]);
  return tiers;
}
