import { backtestRange } from "./flow.ts";
import { type Amounts, expectedLvr, liquidityForAmounts, poolShare, type RebalanceSwap, slippageUsd } from "./math.ts";
import type { Market, ScoringParams, VaultPosition } from "./ranges.ts";

/**
 * rebalance_economics (DES-964): the swap that brings the vault back to the owner's target SOL share, against not
 * swapping (the Rebalance job's baseline).
 *
 * The swap is sized by how far the vault is from its target (SOL in the LP, idle and staked, over the whole value) and
 * paid from idle tokens only: the LP position is the LP job's. Its expected gain is the extra LP income (fees - LVR
 * over the horizon) from the idle tokens it lets the position take in the current range. Price drift is taken as
 * zero, so the swap has no expected gain of its own; staying at the target is the owner's choice of risk, and the
 * bar decides whether it is worth paying for now:
 *
 *   swap only if gain > 2 x cost
 */

export interface RebalanceVault extends VaultPosition {
  /** SOL value of JitoSOL held (counted as SOL exposure, not swappable here). */
  stakedSol: number;
  /** Owner's target SOL share of the vault value (0.5 = 50/50). */
  targetSolShare: number;
}

export interface RebalanceEconomics {
  side: "sell_sol" | "buy_sol";
  /** The swap, USD; 0 when the vault is on target or has no idle token to sell. */
  swapUsd: number;
  /** Expected gain over not swapping over the horizon, USD. */
  gainUsd: number;
  /** Swap fee + slippage + network fee, USD. */
  costUsd: number;
  /** gain > 2 x cost. */
  worthIt: boolean;
  /** 2 x cost. */
  barUsd: number;
  solShare: number;
  targetSolShare: number;
  /** Value off target, USD (positive = too much SOL). */
  offTargetUsd: number;
  /** The swap could not reach the target because idle tokens ran out. */
  limitedByIdle: boolean;
  /** Liquidity the current range gains from the swapped idle tokens, human units. */
  addedLiquidity: number;
  vaultValueUsd: number;
  horizonHours: number;
  estimate: true;
}

export function rebalanceEconomics(vault: RebalanceVault, market: Market, params: ScoringParams): RebalanceEconomics {
  const P = vault.price;
  const { lower: Pa, upper: Pb } = vault.range;
  const H = params.horizonHours;
  const solSol = vault.lp.amountA + vault.idle.amountA + vault.stakedSol;
  const value = solSol * P + vault.lp.amountB + vault.idle.amountB;
  const solShare = value > 0 ? (solSol * P) / value : 0;
  const offTarget = solSol * P - vault.targetSolShare * value;
  const sellSol = offTarget > 0;
  const available = sellSol ? vault.idle.amountA * P : vault.idle.amountB;
  const swapUsd = Math.max(0, Math.min(Math.abs(offTarget), available));
  const swap: RebalanceSwap = { amountUsd: swapUsd, amountIn: sellSol ? swapUsd / P : swapUsd, sellA: sellSol };

  // The swap runs in our own pool and pays our fee.
  const swapFee = swapUsd * params.ourFeeRate;
  const slippage = slippageUsd(swap, P, params.activeLiquidity);
  const cost = swapUsd > 0 ? swapFee + slippage + params.networkCostUsd : 0;

  // What the idle tokens add to the current range before and after the swap (the swap's fee and slippage come out of
  // what is bought).
  const idleAfter: Amounts = sellSol
    ? { amountA: vault.idle.amountA - swap.amountIn, amountB: vault.idle.amountB + swapUsd - swapFee - slippage }
    : { amountA: vault.idle.amountA + (swapUsd - swapFee - slippage) / P, amountB: vault.idle.amountB - swapUsd };
  const L = liquidityForAmounts(vault.lp, P, Pa, Pb);
  const before = L + liquidityForAmounts(vault.idle, P, Pa, Pb);
  const after = L + liquidityForAmounts(idleAfter, P, Pa, Pb);
  const bt = backtestRange(market.bars, Pa / P, Pb / P, H, market.stats);
  const income = (l: number) =>
    bt.volumeInRangeUsd * params.feeRate * poolShare(l, params.activeLiquidity) -
    expectedLvr(l, P, market.stats.hourlyVol, bt.timeInRange, H);
  const gain = swapUsd > 0 ? income(after) - income(before) : 0;

  return {
    side: sellSol ? "sell_sol" : "buy_sol",
    swapUsd,
    gainUsd: gain,
    costUsd: cost,
    worthIt: swapUsd > 0 && gain > 2 * cost,
    barUsd: 2 * cost,
    solShare,
    targetSolShare: vault.targetSolShare,
    offTargetUsd: offTarget,
    limitedByIdle: Math.abs(offTarget) > available,
    addedLiquidity: Math.max(0, after - before),
    vaultValueUsd: value,
    horizonHours: H,
    estimate: true,
  };
}
