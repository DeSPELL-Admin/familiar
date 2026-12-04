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
 * What a new cap does to the tier: a cap below the tier pulls the tier down to it on chain (FamiliarVault
 * `_setCeiling`); any other cap leaves the tier where it is.
 */
export function tierAfterCap(tier: Tier, cap: Tier): Tier {
  return cap < tier ? cap : tier;
}
