import { backtestRange, type FlowBar, type MarketStats, type RangeBacktest } from "./flow.ts";
import {
  type Amounts,
  centeredRange,
  expectedExitHours,
  expectedLvr,
  liquidityForAmounts,
  moveThreshold,
  NO_SWAP,
  poolShare,
  priceToTick,
  type RebalanceSwap,
  rebalanceSwap,
  SOL_USDC_DECIMALS,
  slippageUsd,
  type TokenDecimals,
  tickToPrice,
  valuePerLiquidity,
  widthInTicks,
} from "./math.ts";

/**
 * move_economics (DES-964): the meeting's range score table. Four rows, like meeting #14 in the plan: Hold, Center on
 * 1h TWAP, Center on price, Center on reference, each at the vault's current width, priced over the next 24 hours from
 * 30 days of mainnet Orca SOL/USDC flow. Same formula as the ETH version:
 *
 *   score = expected fees - expected LVR - move cost
 *   move only if score - hold score > max(2 x move cost, 0.1% of the vault value)
 *
 * Fees are an estimate: as if this position sat in Orca's main SOL/USDC pool. The pool's flow in range, at that
 * pool's own fee rate (0.04%), times our share of its active liquidity (read from the Whirlpool account now and held
 * for the whole history). The pool's volume is the flow its own fee drew, so it is priced at that fee; our devnet
 * pool's 0.20% would price the same flow five times higher, and is kept only as a reference field. Swaps in a move run
 * in our pool, so they pay its 0.20%. Every row works with the LP's tokens only; idle tokens are the rebalance job's.
 */

export type CandidateId = "hold" | "twap" | "price" | "reference";

export const CANDIDATE_LABELS: Readonly<Record<CandidateId, string>> = {
  hold: "Hold",
  twap: "Center on 1h TWAP",
  price: "Center on price",
  reference: "Center on reference",
};

/** The vault as the scorer needs it. Prices are USDC per SOL; amounts are human units. */
export interface VaultPosition {
  /** Our (devnet) pool's price now. */
  price: number;
  range: { lower: number; upper: number };
  /** Tokens in the LP position. */
  lp: Amounts;
  /** Tokens in the vault outside the position (not staked). */
  idle: Amounts;
}

export interface ScoringParams {
  /** The fee rate fee income is scored at: the mainnet pool's own (0.0004). */
  feeRate: number;
  /** Our pool's tick spacing (64). */
  tickSpacing: number;
  /** Our devnet pool's fee rate (0.002, DES-962): what the vault's own swaps pay, and the reference fee field. */
  ourFeeRate: number;
  /** The mainnet pool's active liquidity in human units (whirlpool.ts). */
  activeLiquidity: number;
  /** Network fees for a move, USD (Solana base and priority fees; position rent is refunded when the old one closes). */
  networkCostUsd: number;
  horizonHours: number;
  /** A move must gain this many times its cost over holding. Default 2. */
  thresholdMultiple?: number;
  /** The scored pool's token decimals, for prices to ticks. Default SOL/USDC (9/6); JUP/USDC is 6/6. */
  decimals?: TokenDecimals;
  /** The scored pool's pair for the fee note ("JUP/USDC"). Default "SOL/USDC". */
  pair?: string;
}

export interface Market {
  bars: readonly FlowBar[];
  stats: MarketStats;
  /** CoinGecko SOL/USD; null when there is none (the reference row is then left out). */
  reference: number | null;
}

export interface RangeRow {
  id: CandidateId;
  label: string;
  /** Range edges, USDC per SOL, and their ticks in our pool. */
  lower: number;
  upper: number;
  tickLower: number;
  tickUpper: number;
  /** Over the horizon, USD, at the mainnet pool's own fee rate. */
  feeUsd: number;
  /** Reference only, not for the screen: the same flow at our devnet pool's fee rate (five times higher). */
  feeUsdAtOurRate: number;
  lvrUsd: number;
  costUsd: number;
  scoreUsd: number;
  /** The swap a move needs to re-center the vault, USD. 0 for hold. */
  swapUsd: number;
  swapSide: "sell_sol" | "buy_sol" | null;
  swapFeeUsd: number;
  slippageUsd: number;
  networkUsd: number;
  /** Liquidity after the move (or now, for hold), human units, and its share of the mainnet pool's. */
  liquidity: number;
  poolShare: number;
  timeInRange: number;
  volumeInRangeUsd: number;
  backtest: Pick<RangeBacktest, "samples" | "method">;
  /** Expected hours until the price leaves this range (formula 5). */
  exitHours: number;
  /** Score minus hold's; 0 for hold. */
  gainOverHoldUsd: number;
  /** max(2 x cost, 0.1% of value); 0 for hold. */
  thresholdUsd: number;
  /** Gain over hold clears the threshold. Always false for hold. */
  passes: boolean;
  /** Narrower than the vault's current width (the program then needs the owner's signature). */
  narrower: boolean;
}

export interface RangeTable {
  rows: RangeRow[];
  /** The row to act on: the passing move with the largest gain over hold, else hold. */
  pick: CandidateId;
  vaultValueUsd: number;
  horizonHours: number;
  widthTicks: number;
  /** The inputs every row used, for the record. */
  inputs: {
    price: number;
    twap1h: number;
    reference: number | null;
    hourlyVol: number;
    volumePerHourUsd: number;
    activeLiquidity: number;
    feeRate: number;
    ourFeeRate: number;
    historyHours: number;
  };
  estimate: true;
  note: string;
}

const TIE_ORDER: Readonly<Record<CandidateId, number>> = { price: 0, twap: 1, reference: 2, hold: 3 };

/** The screen's line under fee numbers, naming the scored pool's pair ("SOL/USDC", "JUP/USDC"). */
export function feeNote(feeRate: number, pair = "SOL/USDC"): string {
  return `Fees as if this position sat in Orca's main ${pair} pool (${+(feeRate * 100).toFixed(4)}%) · Mainnet data`;
}

export function scoreRanges(vault: VaultPosition, market: Market, params: ScoringParams): RangeTable {
  const P = vault.price;
  const { lower: Pa, upper: Pb } = vault.range;
  const d = params.decimals ?? SOL_USDC_DECIMALS;
  const width = widthInTicks(Pa, Pb, params.tickSpacing, d);
  const currentL = liquidityForAmounts(vault.lp, P, Pa, Pb);
  // Every row works with the LP's tokens only, so a move's gain over hold is the better range and nothing else. Idle
  // tokens are the rebalance job's (rebalance.ts prices putting them to work).
  const lpValue = vault.lp.amountA * P + vault.lp.amountB;
  // The bar is measured against the whole vault: the position's tokens plus idle balances, at today's price.
  const vaultValue = lpValue + vault.idle.amountA * P + vault.idle.amountB;

  const centers: [CandidateId, number][] = [
    ["twap", market.stats.twap1h],
    ["price", P],
  ];
  if (market.reference !== null && market.reference > 0) centers.push(["reference", market.reference]);

  const hold = row("hold", Pa, Pb, Math.round(priceToTick(Pa, d)), Math.round(priceToTick(Pb, d)), true);
  const rows = [hold];
  for (const [id, center] of centers) {
    if (!(center > 0)) continue;
    const { tickLower, tickUpper } = centeredRange(priceToTick(center, d), width, params.tickSpacing);
    rows.push(row(id, tickToPrice(tickLower, d), tickToPrice(tickUpper, d), tickLower, tickUpper, false));
  }
  for (const r of rows) {
    if (r.id === "hold") continue;
    r.gainOverHoldUsd = r.scoreUsd - hold.scoreUsd;
    r.thresholdUsd = moveThreshold(r.costUsd, vaultValue, params.thresholdMultiple ?? 2);
    r.passes = r.gainOverHoldUsd > r.thresholdUsd;
  }
  // Equal gains (the centers often snap to the same ticks) go to the vault's own price, then the TWAP.
  const best = rows
    .filter((r) => r.passes)
    .sort((a, b) => b.gainOverHoldUsd - a.gainOverHoldUsd || TIE_ORDER[a.id] - TIE_ORDER[b.id])[0];

  return {
    rows,
    pick: best?.id ?? "hold",
    vaultValueUsd: vaultValue,
    horizonHours: params.horizonHours,
    widthTicks: width,
    inputs: {
      price: P,
      twap1h: market.stats.twap1h,
      reference: market.reference,
      hourlyVol: market.stats.hourlyVol,
      volumePerHourUsd: market.stats.volumePerHourUsd,
      activeLiquidity: params.activeLiquidity,
      feeRate: params.feeRate,
      ourFeeRate: params.ourFeeRate,
      historyHours: market.stats.hours,
    },
    estimate: true,
    note: feeNote(params.feeRate, params.pair),
  };

  function row(
    id: CandidateId,
    lower: number,
    upper: number,
    tickLower: number,
    tickUpper: number,
    isHold: boolean,
  ): RangeRow {
    const H = params.horizonHours;
    const bt = backtestRange(market.bars, lower / P, upper / P, H, market.stats);
    let swap: RebalanceSwap = NO_SWAP;
    let swapFee = 0;
    let slippage = 0;
    let network = 0;
    let L = currentL;
    if (!isHold) {
      swap = rebalanceSwap(vault.lp, P, lower, upper);
      // The swap runs in our own pool, so it pays our fee: cost is what the vault really pays.
      swapFee = swap.amountUsd * params.ourFeeRate;
      slippage = slippageUsd(swap, P, params.activeLiquidity);
      network = params.networkCostUsd;
      const perL = valuePerLiquidity(P, lower, upper);
      L = perL > 0 ? Math.max(0, lpValue - swapFee - slippage) / perL : 0;
    }
    const share = poolShare(L, params.activeLiquidity);
    const fee = bt.volumeInRangeUsd * params.feeRate * share;
    const lvr = expectedLvr(L, P, market.stats.hourlyVol, bt.timeInRange, H);
    const cost = swapFee + slippage + network;
    return {
      id,
      label: CANDIDATE_LABELS[id],
      lower,
      upper,
      tickLower,
      tickUpper,
      feeUsd: fee,
      feeUsdAtOurRate: bt.volumeInRangeUsd * params.ourFeeRate * share,
      lvrUsd: lvr,
      costUsd: cost,
      scoreUsd: fee - lvr - cost,
      swapUsd: swap.amountUsd,
      swapSide: isHold || swap.amountUsd === 0 ? null : swap.sellA ? "sell_sol" : "buy_sol",
      swapFeeUsd: swapFee,
      slippageUsd: slippage,
      networkUsd: network,
      liquidity: L,
      poolShare: share,
      timeInRange: bt.timeInRange,
      volumeInRangeUsd: bt.volumeInRangeUsd,
      backtest: { samples: bt.samples, method: bt.method },
      exitHours: expectedExitHours(lower / P, upper / P, market.stats.hourlyVol),
      gainOverHoldUsd: 0,
      thresholdUsd: 0,
      passes: false,
      narrower: !isHold && tickUpper - tickLower < width,
    };
  }
}
