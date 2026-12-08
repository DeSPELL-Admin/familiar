/** Chain access for our pool: read its price state, and swap in it with the authority key. */
import { swapInstructions } from "@orca-so/whirlpools";
import { fetchWhirlpool } from "@orca-so/whirlpools-client";
import { type Address, address, type KeyPairSigner } from "@solana/kit";
import { type Chain, sendInstructions } from "./chain.ts";
import { ORCA_DEVNET } from "./cluster.ts";
import type { PoolDeployment } from "./deployment.ts";
import type { FollowPoolState, FollowSwap } from "./pool-math.ts";

const SOL_DECIMALS = 9;

export async function readPoolState(chain: Chain, deployment: PoolDeployment): Promise<FollowPoolState> {
  const pool = await fetchWhirlpool(chain.rpc, address(deployment.pool), { commitment: "confirmed" });
  return {
    sqrtPriceX64: pool.data.sqrtPrice,
    liquidity: pool.data.liquidity,
    feeRate: pool.data.feeRate,
    decimalsA: SOL_DECIMALS,
    decimalsB: deployment.usdcDecimals,
  };
}

/** Exact-in swap in our pool. SOL input is wrapped and unwrapped by the Orca SDK. */
export async function swapInPool(
  chain: Chain,
  deployment: PoolDeployment,
  signer: KeyPairSigner,
  swap: Pick<FollowSwap, "input" | "amount">,
  slippageToleranceBps = 300,
): Promise<string> {
  const mint: Address = address(swap.input === "a" ? deployment.solMint : deployment.usdcMint);
  const { instructions } = await swapInstructions(
    chain.rpc,
    { inputAmount: swap.amount, mint },
    address(deployment.pool),
    { slippageToleranceBps, signer, whirlpoolDeployment: ORCA_DEVNET },
  );
  return sendInstructions(chain, signer, instructions);
}
