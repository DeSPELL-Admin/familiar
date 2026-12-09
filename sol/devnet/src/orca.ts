/** Chain access for our pools (SOL/USDC, JUP/USDC): read the price state, and swap with the authority key. */
import { swapInstructions } from "@orca-so/whirlpools";
import { fetchWhirlpool } from "@orca-so/whirlpools-client";
import { type Address, address, type KeyPairSigner } from "@solana/kit";
import { type Chain, sendInstructions } from "./chain.ts";
import { ORCA_DEVNET } from "./cluster.ts";
import type { PoolPair } from "./pair.ts";
import type { FollowPoolState, FollowSwap } from "./pool-math.ts";

export async function readPoolState(chain: Chain, pair: PoolPair): Promise<FollowPoolState> {
  const pool = await fetchWhirlpool(chain.rpc, address(pair.pool), { commitment: "confirmed" });
  return {
    sqrtPriceX64: pool.data.sqrtPrice,
    liquidity: pool.data.liquidity,
    feeRate: pool.data.feeRate,
    decimalsA: pair.decimalsA,
    decimalsB: pair.decimalsB,
  };
}

/** Exact-in swap in our pool. SOL input is wrapped and unwrapped by the Orca SDK. */
export async function swapInPool(
  chain: Chain,
  pair: PoolPair,
  signer: KeyPairSigner,
  swap: Pick<FollowSwap, "input" | "amount">,
  slippageToleranceBps = 300,
): Promise<string> {
  const mint: Address = address(swap.input === "a" ? pair.mintA : pair.mintB);
  const { instructions } = await swapInstructions(chain.rpc, { inputAmount: swap.amount, mint }, address(pair.pool), {
    slippageToleranceBps,
    signer,
    whirlpoolDeployment: ORCA_DEVNET,
  });
  return sendInstructions(chain, signer, instructions);
}
