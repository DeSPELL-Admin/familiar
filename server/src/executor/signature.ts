/**
 * The owner's approval of one over-limit move: DES-816's EIP-712 `Rebalance`, which `rebalanceWithSignature` checks.
 * It binds the vault's range at the time (from), the new range, the swap, the price window, a nonce and a deadline,
 * under the domain FamiliarVault / 1 / chain id / vault. Every move uses up a nonce, so an approval only holds until the
 * vault next moves; the deadline bounds it in time.
 */
import type { Hex, TickRange } from "@familiar/shared";
import { hashTypedData } from "viem";
import type { MoveRequest } from "./encode.ts";

export const REBALANCE_TYPES = {
  Rebalance: [
    { name: "fromLower", type: "int24" },
    { name: "fromUpper", type: "int24" },
    { name: "tickLower", type: "int24" },
    { name: "tickUpper", type: "int24" },
    { name: "zeroForOne", type: "bool" },
    { name: "amountIn", type: "uint256" },
    { name: "minAmountOut", type: "uint256" },
    { name: "minSqrtPriceX96", type: "uint160" },
    { name: "maxSqrtPriceX96", type: "uint160" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export interface RebalanceApproval {
  /** The chain the vault is on, as the RPC reports it (the vault's domain uses `block.chainid`). */
  chainId: number;
  vault: Hex;
  from: TickRange;
  request: MoveRequest;
  nonce: bigint;
  /** Unix seconds. */
  deadline: bigint;
}

export function rebalanceTypedData(a: RebalanceApproval) {
  return {
    domain: { name: "FamiliarVault", version: "1", chainId: a.chainId, verifyingContract: a.vault },
    types: REBALANCE_TYPES,
    primaryType: "Rebalance" as const,
    message: {
      fromLower: a.from.tickLower,
      fromUpper: a.from.tickUpper,
      tickLower: a.request.tickLower,
      tickUpper: a.request.tickUpper,
      zeroForOne: a.request.swap.zeroForOne,
      amountIn: a.request.swap.amountIn,
      minAmountOut: a.request.swap.minAmountOut,
      minSqrtPriceX96: a.request.minSqrtPriceX96,
      maxSqrtPriceX96: a.request.maxSqrtPriceX96,
      nonce: a.nonce,
      deadline: a.deadline,
    },
  };
}

/** The digest the vault's `rebalanceDigest(m, nonce, deadline)` returns for the same approval. */
export function rebalanceDigest(a: RebalanceApproval): Hex {
  return hashTypedData(rebalanceTypedData(a));
}

/**
 * The typed data as JSON for the web card, which passes it to MetaMask's `eth_signTypedData_v4` unchanged: integers as
 * decimal strings, plus the `EIP712Domain` type wallets expect.
 */
export function typedDataJson(a: RebalanceApproval) {
  const t = rebalanceTypedData(a);
  const m = t.message;
  return {
    domain: t.domain,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...REBALANCE_TYPES,
    },
    primaryType: t.primaryType,
    message: {
      ...m,
      amountIn: m.amountIn.toString(),
      minAmountOut: m.minAmountOut.toString(),
      minSqrtPriceX96: m.minSqrtPriceX96.toString(),
      maxSqrtPriceX96: m.maxSqrtPriceX96.toString(),
      nonce: m.nonce.toString(),
      deadline: m.deadline.toString(),
    },
  };
}
