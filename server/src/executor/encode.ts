/**
 * The vault's move transaction (DES-816 `MoveRequest`) for a council intent, and the limit check on it.
 *
 * Price window: the move only starts while the pool's sqrt price is within the window (`PriceOutsideWindow`
 * otherwise), so nobody can push the price just before the move and have the vault re-center there. The window is
 * centered on the pool price when the bytes are built, `halfWindowTicks` on each side: half the range width, at least
 * one tick spacing and at most 100 ticks (about 1%) for the agent's own move, which goes out within a minute. A move the
 * owner signs waits for a person, so its window is one range width, at most 200 ticks.
 *
 * minAmountOut: the swap input valued at the window's worst price for the seller (the low edge when selling token0,
 * the high edge when selling token1), less the pool fee and less `slippageBps` (1%) for the swap's own price impact.
 */
import type { Hex, TickRange } from "@familiar/shared";
import { decodeFunctionData, encodeFunctionData } from "viem";
import type { SwapPlan } from "../agents/ports.ts";
import { VAULT_MOVE_ABI } from "../agents/simulate.ts";
import { MAX_SQRT_PRICE, MIN_SQRT_PRICE } from "../replayer/pool-math.ts";
import { inToken1, mulDiv, shareBps, vaultValuation, vaultViolation } from "./limits.ts";
import type { VaultSnapshot } from "./vault.ts";

export interface MoveRequest {
  tickLower: number;
  tickUpper: number;
  swap: { zeroForOne: boolean; amountIn: bigint; minAmountOut: bigint };
  minSqrtPriceX96: bigint;
  maxSqrtPriceX96: bigint;
}

export interface WindowRule {
  /** Window half width as a share of the range width. */
  widthShare: number;
  /** Cap on the half width, in ticks. */
  maxTicks: number;
  /** Allowance for the swap's own price impact, basis points. */
  slippageBps: number;
}

/** The agent's own move: sent within a minute of being built. */
export const AGENT_WINDOW: WindowRule = { widthShare: 0.5, maxTicks: 100, slippageBps: 100 };
/** A move the owner signs: waits for a person. */
export const SIGNATURE_WINDOW: WindowRule = { widthShare: 1, maxTicks: 200, slippageBps: 100 };

const Q192 = 2n ** 192n;
const PIPS = 1_000_000n;
const BPS = 10_000n;
const SCALE = 10n ** 18n;

/** Ticks on each side of the pool price. */
export function halfWindowTicks(width: number, tickSpacing: number, rule: WindowRule): number {
  return Math.min(rule.maxTicks, Math.max(tickSpacing, Math.floor(width * rule.widthShare)));
}

/** sqrtPriceX96 moved by `ticks` (1.0001^(ticks/2) on the sqrt price), clamped to the pool's bounds. */
export function shiftSqrtPrice(sqrtPriceX96: bigint, ticks: number): bigint {
  const factor = BigInt(Math.round(1.0001 ** (ticks / 2) * 1e18));
  const shifted = (sqrtPriceX96 * factor) / SCALE;
  if (shifted < MIN_SQRT_PRICE) return MIN_SQRT_PRICE;
  if (shifted > MAX_SQRT_PRICE) return MAX_SQRT_PRICE;
  return shifted;
}

/** The least the swap may return: `amountIn` at the worst window price, less the fee and the impact allowance. */
export function minAmountOut(
  swap: { zeroForOne: boolean; amountIn: bigint },
  window: { minSqrtPriceX96: bigint; maxSqrtPriceX96: bigint },
  feePips: number,
  slippageBps: number,
): bigint {
  if (swap.amountIn === 0n) return 0n;
  const worst = swap.zeroForOne
    ? mulDiv(swap.amountIn, window.minSqrtPriceX96 * window.minSqrtPriceX96, Q192)
    : mulDiv(swap.amountIn, Q192, window.maxSqrtPriceX96 * window.maxSqrtPriceX96);
  return mulDiv(mulDiv(worst, PIPS - BigInt(feePips), PIPS), BPS - BigInt(slippageBps), BPS);
}

/** The `MoveRequest` for a move to `to` with `swap`, built against the vault and pool as read. */
export function buildMoveRequest(
  vault: Pick<VaultSnapshot, "range" | "pool">,
  to: TickRange,
  swap: { zeroForOne: SwapPlan["zeroForOne"]; amountIn: SwapPlan["amountIn"] | bigint },
  rule: WindowRule,
): MoveRequest {
  const width = vault.range.tickUpper - vault.range.tickLower;
  const half = halfWindowTicks(width, vault.pool.tickSpacing, rule);
  const window = {
    minSqrtPriceX96: shiftSqrtPrice(vault.pool.sqrtPriceX96, -half),
    maxSqrtPriceX96: shiftSqrtPrice(vault.pool.sqrtPriceX96, half),
  };
  const amountIn = BigInt(swap.amountIn);
  if (amountIn < 0n) throw new Error("swap amountIn is negative");
  const sw = { zeroForOne: swap.zeroForOne, amountIn };
  return {
    tickLower: to.tickLower,
    tickUpper: to.tickUpper,
    swap: { ...sw, minAmountOut: minAmountOut(sw, window, vault.pool.fee, rule.slippageBps) },
    ...window,
  };
}

/**
 * Why a move's own slippage protection is looser than `rule` allows, or null when it is not: its price window may span
 * at most twice the rule's half window (it was centred on the pool price when built, which may have moved since), and
 * `minAmountOut` may not be below what `minAmountOut()` gives for that window. The executor checks the bytes it is
 * handed with this, whoever encoded them.
 */
export function protectionMismatch(
  vault: Pick<VaultSnapshot, "range" | "pool">,
  m: MoveRequest,
  rule: WindowRule,
): string | null {
  const width = vault.range.tickUpper - vault.range.tickLower;
  const half = halfWindowTicks(width, vault.pool.tickSpacing, rule);
  // A window open to the pool's price bounds fails here too. One tick of room for the rounding in shiftSqrtPrice.
  if (m.maxSqrtPriceX96 > shiftSqrtPrice(m.minSqrtPriceX96, 2 * half + 1)) {
    return `has a price window wider than ${2 * half} ticks`;
  }
  const least = minAmountOut(m.swap, m, vault.pool.fee, rule.slippageBps);
  if (m.swap.minAmountOut < least) {
    return `accepts ${m.swap.minAmountOut} out of the swap, less than the ${least} its price window allows`;
  }
  return null;
}

export function encodeRebalance(m: MoveRequest): Hex {
  return encodeFunctionData({ abi: VAULT_MOVE_ABI, functionName: "rebalance", args: [m] });
}

/** The `MoveRequest` inside `rebalance` calldata, or null when the bytes are not that call. */
export function decodeRebalance(data: Hex): MoveRequest | null {
  try {
    const call = decodeFunctionData({ abi: VAULT_MOVE_ABI, data });
    if (call.functionName !== "rebalance") return null;
    const [m] = call.args;
    return {
      tickLower: m.tickLower,
      tickUpper: m.tickUpper,
      swap: { zeroForOne: m.swap.zeroForOne, amountIn: m.swap.amountIn, minAmountOut: m.swap.minAmountOut },
      minSqrtPriceX96: m.minSqrtPriceX96,
      maxSqrtPriceX96: m.maxSqrtPriceX96,
    };
  } catch {
    return null;
  }
}

export interface LimitJudgement {
  /** ABI-encoded FamiliarLimits error, "0x" when the agent may send the move alone. */
  violation: Hex;
  /** Swap input in raw token1 (rounded up) and the vault in raw token1 (rounded down), as `previewRebalance` returns. */
  swapValue: bigint;
  vaultValue: bigint;
  /** Swap value / vault value, basis points rounded up: the tier share the limit is compared with. */
  shareBps: bigint;
  /** Whether the pool price is inside the move's window (the vault reverts `PriceOutsideWindow` otherwise). */
  inWindow: boolean;
}

/**
 * The vault's own check of the agent's move (`_precheck` window, `_valuation`, `_violation`), on state read at one
 * block. The tier, its limits and the last move time come from the contract, not from the council.
 */
export function judgeMove(vault: VaultSnapshot, m: MoveRequest): LimitJudgement {
  const price = vault.pool.sqrtPriceX96;
  const { swapX64, vaultX64 } = vaultValuation(vault.holdings, price, m.swap);
  const violation = vaultViolation(vault.hasRange, vault.limit, {
    fromLower: vault.range.tickLower,
    fromUpper: vault.range.tickUpper,
    toLower: m.tickLower,
    toUpper: m.tickUpper,
    swapX64,
    vaultX64,
    lastMoveAt: vault.lastMoveAt,
    at: vault.timestamp,
  });
  return {
    violation,
    ...inToken1(swapX64, vaultX64),
    shareBps: shareBps(swapX64, vaultX64),
    inWindow: price >= m.minSqrtPriceX96 && price <= m.maxSqrtPriceX96,
  };
}
