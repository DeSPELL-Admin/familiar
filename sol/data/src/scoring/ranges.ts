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
  slippageUsd,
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
 * Fees are an estimate: the mainnet pool's flow in range, at our pool's fee rate, times our share of the mainnet
 * pool's active liquidity (read from the Whirlpool account now and held for the whole history).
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
  /** Our pool's fee rate (0.002 for the devnet pool, DES-962). */
  feeRate: number;
  /** Our pool's tick spacing (64). */
  tickSpacing: number;
  /** The mainnet pool's fee rate (0.0004), for the comparison column. */
  sourceFeeRate: number;
  /** The mainnet pool's active liquidity in human units (whirlpool.ts). */
  activeLiquidity: number;
  /** Network fees for a move, USD (Solana base and priority fees; position rent is refunded when the old one closes). */
  networkCostUsd: number;
  horizonHours: number;
  /** A move must gain this many times its cost over holding. Default 2. */
  thresholdMultiple?: number;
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
  /** Over the horizon, USD. */
  feeUsd: number;
  /** The same flow at the mainnet pool's own fee rate: what the fee would be if our rate drove no flow away. */
  feeUsdAtSourceRate: number;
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
    sourceFeeRate: number;
    historyHours: number;
  };
  estimate: true;
  note: string;
}

const TIE_ORDER: Readonly<Record<CandidateId, number>> = { price: 0, twap: 1, reference: 2, hold: 3 };

export const RANGE_NOTE =
  "Estimate: mainnet Orca SOL/USDC trade flow with our pool's fee rate applied, our share of the pool's active liquidity now.";

export function scoreRanges(vault: VaultPosition, market: Market, params: ScoringParams): RangeTable {
  const P = vault.price;
  const { lower: Pa, upper: Pb } = vault.range;
  const width = widthInTicks(Pa, Pb, params.tickSpacing);
  const currentL = liquidityForAmounts(vault.lp, P, Pa, Pb);
  const holdings: Amounts = {
    amountA: vault.lp.amountA + vault.idle.amountA,
    amountB: vault.lp.amountB + vault.idle.amountB,
  };
  // Like the vault: the position's tokens plus idle balances, at today's price.
  const vaultValue = holdings.amountA * P + holdings.amountB;

  const centers: [CandidateId, number][] = [
    ["twap", market.stats.twap1h],
    ["price", P],
  ];
  if (market.reference !== null && market.reference > 0) centers.push(["reference", market.reference]);

  const hold = row("hold", Pa, Pb, priceToTickRounded(Pa), priceToTickRounded(Pb), true);
  const rows = [hold];
  for (const [id, center] of centers) {
    if (!(center > 0)) continue;
    const { tickLower, tickUpper } = centeredRange(priceToTick(center), width, params.tickSpacing);
    rows.push(row(id, tickToPrice(tickLower), tickToPrice(tickUpper), tickLower, tickUpper, false));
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
      sourceFeeRate: params.sourceFeeRate,
      historyHours: market.stats.hours,
    },
    estimate: true,
    note: RANGE_NOTE,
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
      swap = rebalanceSwap(holdings, P, lower, upper);
      swapFee = swap.amountUsd * params.feeRate;
      slippage = slippageUsd(swap, P, params.activeLiquidity);
      network = params.networkCostUsd;
      const perL = valuePerLiquidity(P, lower, upper);
      L = perL > 0 ? Math.max(0, vaultValue - swapFee - slippage) / perL : 0;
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
      feeUsdAtSourceRate: bt.volumeInRangeUsd * params.sourceFeeRate * share,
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

function priceToTickRounded(price: number): number {
  return Math.round(priceToTick(price));
}
