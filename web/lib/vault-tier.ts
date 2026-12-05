import type { Hex } from "@familiar/shared";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { ReadCall } from "./owner-liquidity.ts";

/**
 * The vault's tier as the chain has it now. The browser keeps the tier a vault was made with (vault-store), but the
 * owner and the scorer change it afterwards, so a list that shows it reads it from the vault.
 */

const TIER_ABI = parseAbi(["function tier() view returns (uint8)"]);

export async function readVaultTier(vault: Hex, read: ReadCall): Promise<number> {
  const data = await read({ to: vault, data: encodeFunctionData({ abi: TIER_ABI, functionName: "tier" }) });
  const tier = decodeFunctionResult({ abi: TIER_ABI, functionName: "tier", data });
  if (!Number.isInteger(tier) || tier < 0 || tier > 3) throw new Error(`the vault answered tier ${tier}`);
  return tier;
}

/** The tier to show: the chain's when it has been read, else the last one the vault page saw, else the first one. */
export function shownTier(v: { tier: number; tierSeen?: number }, onChain: number | undefined): number {
  return onChain ?? v.tierSeen ?? v.tier;
}
