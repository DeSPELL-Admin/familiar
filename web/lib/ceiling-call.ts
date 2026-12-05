import { isTier, type Tier } from "@familiar/shared";
import { encodeFunctionData, type Hex, parseAbi } from "viem";

const VAULT_CEILING_ABI = parseAbi(["function setTierCeiling(uint8 newCeiling)"]);

/** The vault's `setTierCeiling`, sent from the owner's wallet: the highest tier the scorer may climb to by results. */
export function ceilingCall(vault: Hex, to: Tier): { to: Hex; data: Hex } {
  if (!isTier(to)) throw new Error(`Tier ${to} is not a tier`);
  return {
    to: vault,
    data: encodeFunctionData({ abi: VAULT_CEILING_ABI, functionName: "setTierCeiling", args: [to] }),
  };
}

/**
 * What a new cap does to the tier, as FamiliarVault `_setCeiling` does it: only a lowered cap below the tier pulls the
 * tier down to it. Raising the cap (or setting the same one) keeps a tier the owner set above it.
 */
export function tierAfterCap(tier: Tier, fromCap: Tier, toCap: Tier): Tier {
  return toCap < fromCap && tier > toCap ? toCap : tier;
}
