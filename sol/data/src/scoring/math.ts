/**
 * Concentrated-liquidity math for the Solana scorer (DES-964), ported from the ETH version (server/src/agents/math.ts,
 * DES-819 "decision formula"). Orca Whirlpools use the same tick base (1.0001) and the same sqrt-price liquidity math as
 * Uniswap v3/v4, so the formulas carry over unchanged.
 *
 * Units: price = USDC per SOL (token B per token A after decimals: SOL is token A with 9 decimals, USDC token B with
 * 6). Liquidity is scaled so that value = L (2 sqrt(P) - sqrt(Pa) - P / sqrt(Pb)) comes out in USDC, which we take as
 * one dollar. Time is in hours.
 *
 *   1. position value     V = L (2 sqrt(P) - sqrt(Pa) - P / sqrt(Pb))
 *   2. expected fees      volume in range x fee rate x (our L / (active L + our L))
 *   3. candidates         same width, centered on spot / 1h TWAP / reference, plus hold
 *   4. expected LVR       (sigma^2 / 4) x L sqrt(P) x time in range x H   (Milionis et al. 2022)
 *   5. time to exit       E[tau] = (x - a)(b - x) / sigma^2 (driftless Brownian motion in log price)
 *   score = fees - LVR - move cost; move only if score - hold score > max(2 x move cost, 0.1% of V)
 */

const LN_TICK_BASE = Math.log(1.0001);

export interface TokenDecimals {
  /** Token A (SOL): 9. */
  decimalsA: number;
  /** Token B (USDC): 6. */
  decimalsB: number;
}

export const SOL_USDC_DECIMALS: TokenDecimals = { decimalsA: 9, decimalsB: 6 };

/** Human price (B per A) at a tick. */
export function tickToPrice(tick: number, d: TokenDecimals = SOL_USDC_DECIMALS): number {
  return 1.0001 ** tick * 10 ** (d.decimalsA - d.decimalsB);
}

/** Fractional tick for a human price. */
export function priceToTick(price: number, d: TokenDecimals = SOL_USDC_DECIMALS): number {
  return Math.log(price / 10 ** (d.decimalsA - d.decimalsB)) / LN_TICK_BASE;
}

/** On-chain liquidity (u128, raw) to the human-unit liquidity used here. */
export function humanLiquidity(raw: bigint | string, d: TokenDecimals = SOL_USDC_DECIMALS): number {
  return Number(BigInt(raw)) / 10 ** ((d.decimalsA + d.decimalsB) / 2);
}

export interface Amounts {
  /** SOL. */
  amountA: number;
  /** USDC. */
  amountB: number;
}

/** Token amounts a position of liquidity L holds at price P in [Pa, Pb]. */
export function positionAmounts(L: number, P: number, Pa: number, Pb: number): Amounts {
  const sp = Math.sqrt(P);
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return { amountA: L * (1 / sa - 1 / sb), amountB: 0 };
  if (P >= Pb) return { amountA: 0, amountB: L * (sb - sa) };
  return { amountA: L * (1 / sp - 1 / sb), amountB: L * (sp - sa) };
}

/** Value in USDC of one unit of liquidity in [Pa, Pb] at price P. Inside the range: 2 sqrt(P) - sqrt(Pa) - P/sqrt(Pb). */
export function valuePerLiquidity(P: number, Pa: number, Pb: number): number {
  const a = positionAmounts(1, P, Pa, Pb);
  return a.amountA * P + a.amountB;
}

export function positionValue(L: number, P: number, Pa: number, Pb: number): number {
  return L * valuePerLiquidity(P, Pa, Pb);
}

/** The most liquidity the given amounts can provide in [Pa, Pb] at price P (the scarcer token limits it). */
export function liquidityForAmounts(amounts: Amounts, P: number, Pa: number, Pb: number): number {
  const per = positionAmounts(1, P, Pa, Pb);
  const fromA = per.amountA > 0 ? amounts.amountA / per.amountA : Number.POSITIVE_INFINITY;
  const fromB = per.amountB > 0 ? amounts.amountB / per.amountB : Number.POSITIVE_INFINITY;
  const L = Math.min(fromA, fromB);
  return Number.isFinite(L) && L > 0 ? L : 0;
}

export interface RebalanceSwap {
  /** Size of the swap in USDC at price P. */
  amountUsd: number;
  /** What the vault sells, in the sold token (SOL when `sellA`). */
  amountIn: number;
  /** true: sell SOL for USDC. */
  sellA: boolean;
}

export const NO_SWAP: RebalanceSwap = { amountUsd: 0, amountIn: 0, sellA: false };

/** The swap that turns the holdings into the token mix a range needs at price P, keeping the value. */
export function rebalanceSwap(holdings: Amounts, P: number, Pa: number, Pb: number): RebalanceSwap {
  const value = holdings.amountA * P + holdings.amountB;
  const perL = valuePerLiquidity(P, Pa, Pb);
  if (value <= 0 || perL <= 0) return NO_SWAP;
  const target = positionAmounts(value / perL, P, Pa, Pb);
  const deltaB = target.amountB - holdings.amountB;
  const sellA = deltaB > 0;
  return { amountUsd: Math.abs(deltaB), amountIn: sellA ? deltaB / P : -deltaB, sellA };
}

/**
 * Price-impact loss in USDC (excluding the pool fee) of an exact-input swap against constant liquidity L at price P.
 * Assumes the swap stays inside the current liquidity band; with no liquidity the whole input counts as lost.
 */
export function slippageUsd(swap: RebalanceSwap, P: number, L: number): number {
  if (!(swap.amountIn > 0)) return 0;
  const valueIn = swap.sellA ? swap.amountIn * P : swap.amountIn;
  if (L <= 0) return valueIn;
  const sp = Math.sqrt(P);
  if (swap.sellA) {
    // SOL in, the price falls: 1/sqrt(P) rises by amountIn / L.
    const spAfter = 1 / (1 / sp + swap.amountIn / L);
    return Math.max(0, valueIn - L * (sp - spAfter));
  }
  // USDC in, the price rises: sqrt(P) rises by amountIn / L.
  const spAfter = sp + swap.amountIn / L;
  return Math.max(0, valueIn - L * (1 / sp - 1 / spAfter) * P);
}

/** Sample standard deviation of log returns between consecutive prices. */
export function stepVolatility(prices: readonly number[]): number {
  const returns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    const prev = prices[i - 1] as number;
    const cur = prices[i] as number;
    if (prev > 0 && cur > 0) returns.push(Math.log(cur / prev));
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

/** Geometric mean price (what a tick-accumulator TWAP measures). NaN with no prices. */
export function geometricTwap(prices: readonly number[]): number {
  const valid = prices.filter((p) => p > 0);
  if (valid.length === 0) return Number.NaN;
  return Math.exp(valid.reduce((s, p) => s + Math.log(p), 0) / valid.length);
}

/**
 * Expected hours until the price leaves a range (formula 5): E[tau] = (x - a)(b - x) / sigma^2 in log price, which is
 * w^2 / sigma^2 for a centered range of log half-width w. Ratios are range edges over the current price; 0 outside.
 */
export function expectedExitHours(lowerRatio: number, upperRatio: number, hourlyVol: number): number {
  const a = Math.log(lowerRatio);
  const b = Math.log(upperRatio);
  if (!(a < 0 && b > 0)) return 0;
  if (hourlyVol <= 0) return Number.POSITIVE_INFINITY;
  return (-a * b) / hourlyVol ** 2;
}

/** Expected LVR in USD (formula 4): (sigma^2 / 4) x L sqrt(P) x time in range x hours. */
export function expectedLvr(L: number, P: number, hourlyVol: number, timeInRange: number, hours: number): number {
  return (hourlyVol ** 2 / 4) * L * Math.sqrt(P) * timeInRange * hours;
}

/** Our share of fees when our liquidity L sits next to `others` (the mainnet pool's active liquidity). */
export function poolShare(L: number, others: number): number {
  return L > 0 ? L / (Math.max(0, others) + L) : 0;
}

/** Minimum gain over hold for a move: max(multiple x move cost, 0.1% of the vault value). */
export function moveThreshold(moveCost: number, vaultValue: number, multiple = 2): number {
  return Math.max(multiple * moveCost, 0.001 * vaultValue);
}

/** Range of `widthTicks` centered on a (fractional) tick, snapped to the tick spacing. The width is kept exactly. */
export function centeredRange(
  centerTick: number,
  widthTicks: number,
  tickSpacing: number,
): { tickLower: number; tickUpper: number } {
  // `+ 0` turns -0 into 0 so ranges compare and serialize cleanly.
  const tickLower = Math.round((centerTick - widthTicks / 2) / tickSpacing) * tickSpacing + 0;
  return { tickLower, tickUpper: tickLower + widthTicks };
}

/** A range's width in ticks, rounded to the tick spacing (at least one spacing). */
export function widthInTicks(lower: number, upper: number, tickSpacing: number, d = SOL_USDC_DECIMALS): number {
  const raw = priceToTick(upper, d) - priceToTick(lower, d);
  return Math.max(tickSpacing, Math.round(raw / tickSpacing) * tickSpacing);
}
