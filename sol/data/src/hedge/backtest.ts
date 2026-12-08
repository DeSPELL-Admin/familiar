/**
 * Paper P&L of the LP hedge (DES-967), against the same LP unhedged (the Hedge job's baseline).
 *
 * The LP keeps the vault's range shape and value, placed at the start of the price path: the range edges are the same
 * ratios of the price as now (lower / price, upper / price) and the liquidity gives the LP's value now. Along the path
 * (sol/data OHLCV closes, oldest first) the paper short starts at its target (a hedge already running, so no opening
 * trade is charged) and follows `sizeHedge` every bar: drift, out-of-range or the funding rule. Over each bar:
 *
 *   unhedged      V(t) = L (2 sqrt(P) - sqrt(Pa) - P / sqrt(Pb))   (math.ts, constant L: fees and LVR are not here)
 *   short P&L     -short x (P(t+1) - P(t))
 *   funding       short x P(t) x fundingHourly x hours  (positive funding: longs pay the short)
 *   cost          |resize| x P x tradeCost  (perp taker fee and slippage, default 0.05% of the resized notional)
 *   hedged risk   H(t) = V(t) + short P&L so far  (the price risk the hedge changes)
 *   hedged end    H(end) - funding paid - costs
 *
 * Measured as shares of the starting LP value:
 *   swing         root mean square of bar-to-bar value changes, scaled to the window (x sqrt(changes)); not demeaned,
 *                 so a steady trend counts as swing too
 *   max drawdown  largest fall from a running peak
 *   Swing and drawdown are measured on V and H, without funding and cost: those are their own terms in the score, so
 *   they are counted once.
 *   score         (swing unhedged - swing hedged) + (drawdown unhedged - drawdown hedged) - funding paid - cost
 *
 * The score is the hedge's result minus the baseline's, so the hedge beat the unhedged LP when it is above 0.
 * A hedge cannot reduce LVR: LVR is the same with or without it and is left out of both sides.
 */
import type { FlowBar } from "../scoring/flow.ts";
import { positionAmounts, valuePerLiquidity } from "../scoring/math.ts";
import { capShare, type HedgeTier, type HedgeTrigger, sizeHedge } from "./sizing.ts";

/** Perp taker fee plus slippage on the resized notional. */
export const PAPER_TRADE_COST = 0.0005;

export interface HedgeBacktestInput {
  /** Price path, oldest first (15-minute closes from the mainnet pool). */
  bars: readonly FlowBar[];
  /** The LP now: its price, range and value in USD. */
  position: { price: number; range: { lower: number; upper: number }; valueUsd: number };
  targetRatio: number;
  tier: HedgeTier;
  /** Funding per hour, positive = longs pay shorts; held for the whole path (CoinGecko gives only the current rate). */
  fundingHourly: number | null;
  /** Default PAPER_TRADE_COST. */
  tradeCost?: number;
}

export interface HedgeResize {
  t: number;
  price: number;
  fromSol: number;
  toSol: number;
  trigger: HedgeTrigger;
}

export interface HedgeBacktest {
  from: number;
  to: number;
  bars: number;
  startValueUsd: number;
  /** Share of the starting value. */
  swingUnhedged: number;
  swingHedged: number;
  /** swingHedged / swingUnhedged - 1: -0.23 = the hedge took 23% of the swing away. */
  swingChange: number;
  maxDrawdownUnhedged: number;
  maxDrawdownHedged: number;
  swingReduced: number;
  drawdownReduced: number;
  /** Funding the short paid (negative = it was paid), share of the starting value. */
  funding: number;
  cost: number;
  /** Short P&L over the path, share of the starting value (part of the hedged value, not of the score). */
  shortPnl: number;
  /** End values, share of the starting value; the hedged one after funding and cost. */
  endUnhedged: number;
  endHedged: number;
  /** swingReduced + drawdownReduced - funding - cost. */
  score: number;
  /** score > 0: the hedge beat the unhedged LP. */
  beatBaseline: boolean;
  resizes: HedgeResize[];
  paper: true;
}

/** Window swing: RMS of bar-to-bar changes x sqrt(number of changes) = sqrt(sum of squared changes). */
export function windowSwing(values: readonly number[]): number {
  let sum = 0;
  for (let i = 1; i < values.length; i++) sum += ((values[i] as number) - (values[i - 1] as number)) ** 2;
  return Math.sqrt(sum);
}

/** Largest fall from a running peak, in the values' own units. */
export function maxDrawdown(values: readonly number[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    worst = Math.max(worst, peak - v);
  }
  return worst;
}

export function backtestHedge(input: HedgeBacktestInput): HedgeBacktest {
  const bars = input.bars;
  const first = bars[0];
  const last = bars.at(-1);
  if (first === undefined || last === undefined || bars.length < 2) throw new RangeError("a hedge backtest needs bars");
  const { price, range, valueUsd } = input.position;
  if (!(price > 0 && range.lower > 0 && range.upper > range.lower && valueUsd > 0)) {
    throw new RangeError("the position needs a price, a range and a value");
  }
  const tradeCost = input.tradeCost ?? PAPER_TRADE_COST;

  // The same range shape and value, placed at the start of the path.
  const p0 = first.close;
  const Pa = p0 * (range.lower / price);
  const Pb = p0 * (range.upper / price);
  const L = valueUsd / valuePerLiquidity(p0, Pa, Pb);
  const lpValue = (p: number) => L * valuePerLiquidity(p, Pa, Pb);
  const lpSol = (p: number) => L * positionAmounts(1, p, Pa, Pb).amountA;
  const v0 = lpValue(p0);

  const unhedged: number[] = [];
  /** LP + short P&L, without funding and cost. */
  const hedged: number[] = [];
  const resizes: HedgeResize[] = [];
  // A hedge already running: the short starts at its target, with no opening trade to charge.
  let short = Math.min(Math.max(0, input.targetRatio), capShare(input.tier)) * lpSol(p0);
  let shortPnl = 0;
  let fundingPaid = 0;
  let cost = 0;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i] as FlowBar;
    const p = bar.close;
    if (i > 0) {
      const prev = bars[i - 1] as FlowBar;
      const hours = (bar.t - prev.t) / 3_600;
      shortPnl += -short * (p - prev.close);
      // Positive funding: longs pay the short, so the short pays a negative amount.
      fundingPaid -= short * prev.close * (input.fundingHourly ?? 0) * hours;
    }
    const sizing = sizeHedge({
      deltaSol: lpSol(p),
      shortSol: short,
      targetRatio: input.targetRatio,
      on: true,
      tier: input.tier,
      price: p,
      range: { lower: Pa, upper: Pb },
      fundingHourly: input.fundingHourly,
      justMoved: false,
      riskSignal: false,
    });
    if (sizing.resize && sizing.trigger !== null) {
      cost += Math.abs(sizing.nextShortSol - short) * p * tradeCost;
      resizes.push({ t: bar.t, price: p, fromSol: short, toSol: sizing.nextShortSol, trigger: sizing.trigger });
      short = sizing.nextShortSol;
    }
    const v = lpValue(p);
    unhedged.push(v / v0);
    hedged.push((v + shortPnl) / v0);
  }

  const swingUnhedged = windowSwing(unhedged);
  const swingHedged = windowSwing(hedged);
  const maxDrawdownUnhedged = maxDrawdown(unhedged);
  const maxDrawdownHedged = maxDrawdown(hedged);
  const swingReduced = swingUnhedged - swingHedged;
  const drawdownReduced = maxDrawdownUnhedged - maxDrawdownHedged;
  const funding = fundingPaid / v0;
  const costShare = cost / v0;
  const score = swingReduced + drawdownReduced - funding - costShare;
  return {
    from: first.t,
    to: last.t + last.seconds,
    bars: bars.length,
    startValueUsd: v0,
    swingUnhedged,
    swingHedged,
    swingChange: swingUnhedged > 0 ? swingHedged / swingUnhedged - 1 : 0,
    maxDrawdownUnhedged,
    maxDrawdownHedged,
    swingReduced,
    drawdownReduced,
    funding,
    cost: costShare,
    shortPnl: shortPnl / v0,
    endUnhedged: unhedged.at(-1) as number,
    endHedged: (hedged.at(-1) as number) - fundingPaid / v0 - cost / v0,
    score,
    beatBaseline: score > 0,
    resizes,
    paper: true,
  };
}

/**
 * The bars whose closes span the last `hours` of a path (all of it when shorter): the first one closes `hours` before
 * the last close, so the window holds `hours` of close-to-close changes.
 */
export function lastHours(bars: readonly FlowBar[], hours: number): FlowBar[] {
  const last = bars.at(-1);
  if (last === undefined) return [];
  const endClose = last.t + last.seconds;
  return bars.filter((b) => b.t + b.seconds >= endClose - hours * 3_600);
}
