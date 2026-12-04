/**
 * The vault's limit check (DES-816 `FamiliarLimits.check` and `FamiliarVault._valuation`), ported to exact integer
 * math. The executor runs it on state read from the vault and, at the same block, asks the vault itself
 * (`previewRebalance`); an agent move goes out alone only when both say it fits.
 *
 * The tier share is "rebalancing swap value / vault value": the swap input valued in token1 at the pool price, rounded
 * up, over the vault (position at the pool price plus idle tokens, uncollected fees excluded) in token1, rounded down,
 * both times 2^64; the share in basis points is rounded up. Same order of checks as the library: tier 0, cooldown,
 * width, edge shift, share. The vault adds `UnknownRange` before them while it has never placed liquidity.
 */
import type { Hex } from "@familiar/shared";
import { encodeErrorResult } from "viem";
import { FAMILIAR_ERRORS } from "../agents/revert.ts";

const Q64 = 2n ** 64n;
const BPS = 10_000n;

/** a * b / d rounded down or up (FullMath.mulDiv / mulDivRoundingUp). */
export function mulDiv(a: bigint, b: bigint, d: bigint, roundUp = false): bigint {
  const q = (a * b) / d;
  return roundUp && (a * b) % d !== 0n ? q + 1n : q;
}

/**
 * `FamiliarVault._token0ValueX64`: amount0 in token1 times 2^64 at a sqrt price, rounded once below sqrt price 2^128 and
 * twice in the same direction above it.
 */
export function token0ValueX64(amount0: bigint, sqrtPriceX96: bigint, roundUp: boolean): bigint {
  const s = sqrtPriceX96;
  if (s < 2n ** 128n) return mulDiv(amount0, s * s, Q64 * Q64, roundUp);
  return mulDiv(amount0, mulDiv(s, s, Q64, roundUp), Q64, roundUp);
}

export interface Holdings {
  amount0: bigint;
  amount1: bigint;
}

export interface SwapInput {
  zeroForOne: boolean;
  amountIn: bigint;
}

/** `FamiliarVault._valuation`: the swap input (rounded up) and the vault (rounded down) in token1 times 2^64. */
export function vaultValuation(
  holdings: Holdings,
  sqrtPriceX96: bigint,
  swap: SwapInput,
): { swapX64: bigint; vaultX64: bigint } {
  return {
    vaultX64: token0ValueX64(holdings.amount0, sqrtPriceX96, false) + holdings.amount1 * Q64,
    swapX64: swap.zeroForOne ? token0ValueX64(swap.amountIn, sqrtPriceX96, true) : swap.amountIn * Q64,
  };
}

/** `FamiliarLimits.checkShare`'s share in basis points, rounded up; no swap is 0, an empty vault is unbounded. */
export function shareBps(swapX64: bigint, vaultX64: bigint): bigint {
  if (swapX64 === 0n) return 0n;
  return vaultX64 === 0n ? 2n ** 256n - 1n : mulDiv(swapX64, BPS, vaultX64, true);
}

/**
 * The tier share as FamiliarVault computes it, from raw holdings (position plus idle) at a sqrt price. Kept for the
 * tests that size swaps against it.
 */
export function vaultShareBps(holdings: Holdings, sqrtPriceX96: bigint, swap: SwapInput): bigint {
  if (swap.amountIn === 0n) return 0n;
  const { swapX64, vaultX64 } = vaultValuation(holdings, sqrtPriceX96, swap);
  return vaultX64 === 0n ? BigInt(Number.MAX_SAFE_INTEGER) : mulDiv(swapX64, BPS, vaultX64, true);
}

/** `FamiliarLimits.Limit`. */
export interface Limit {
  shareBps: number;
  /** Zero at tier 0. */
  moveMultiple: number;
  cooldown: number;
}

/** `FamiliarLimits.limitOf`: the tier's limits, with the vault's tier 1, 2 and 3 cooldowns in seconds. */
export function limitOf(tier: number, cooldowns: readonly [number, number, number]): Limit {
  switch (tier) {
    case 0:
      return { shareBps: 0, moveMultiple: 0, cooldown: 0 };
    case 1:
      return { shareBps: 1_000, moveMultiple: 1, cooldown: cooldowns[0] };
    case 2:
      return { shareBps: 2_500, moveMultiple: 2, cooldown: cooldowns[1] };
    case 3:
      return { shareBps: 5_000, moveMultiple: 4, cooldown: cooldowns[2] };
    default:
      throw new Error(`tier ${tier} is not 0 to 3`);
  }
}

/** `FamiliarLimits.Move`, with the values in token1 times 2^64 as the vault passes them. */
export interface MoveFacts {
  fromLower: number;
  fromUpper: number;
  toLower: number;
  toUpper: number;
  swapX64: bigint;
  vaultX64: bigint;
  /** Unix seconds of the previous move, 0 when none. */
  lastMoveAt: bigint;
  /** Unix seconds the move is judged at. */
  at: bigint;
}

const encode = (errorName: string, args: readonly unknown[] = []): Hex =>
  encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName, args } as Parameters<typeof encodeErrorResult>[0]);

/**
 * `FamiliarLimits.check`: the ABI-encoded error the agent's move would revert with, or "0x" when it fits. Same order and
 * same arguments as the library, so the result can be compared byte for byte with `previewRebalance`.
 */
export function checkLimits(limit: Limit, move: MoveFacts): Hex {
  if (limit.moveMultiple === 0) return encode("SignatureRequired");
  if (move.lastMoveAt !== 0n) {
    const readyAt = move.lastMoveAt + BigInt(limit.cooldown);
    if (move.at < readyAt) return encode("CooldownActive", [readyAt]);
  }
  const width = move.fromUpper - move.fromLower;
  const newWidth = move.toUpper - move.toLower;
  if (newWidth !== width) return encode("WidthChanged", [newWidth, width]);
  const shift = Math.abs(move.toLower - move.fromLower);
  const maxShift = width * limit.moveMultiple;
  if (shift > maxShift) return encode("MoveWidthExceeded", [shift, maxShift]);
  if (move.swapX64 === 0n) return "0x";
  const share = shareBps(move.swapX64, move.vaultX64);
  if (share > BigInt(limit.shareBps)) return encode("TierShareExceeded", [share, BigInt(limit.shareBps)]);
  return "0x";
}

/** `FamiliarVault._violation`: `UnknownRange` before any limit while the vault has never placed liquidity. */
export function vaultViolation(hasRange: boolean, limit: Limit, move: MoveFacts): Hex {
  if (!hasRange) return encode("UnknownRange");
  return checkLimits(limit, move);
}

/** `FamiliarVault._inToken1`: the values back in token1, the swap rounded up and the vault down. */
export function inToken1(swapX64: bigint, vaultX64: bigint): { swapValue: bigint; vaultValue: bigint } {
  return { swapValue: swapX64 / Q64 + (swapX64 % Q64 === 0n ? 0n : 1n), vaultValue: vaultX64 / Q64 };
}
