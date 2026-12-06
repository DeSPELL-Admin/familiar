/**
 * Deterministic math behind the agents' tools: Uniswap v3/v4 concentrated-liquidity position math, the move economics
 * (DES-819 "decision formula"), realized volatility and the in-range backtest.
 *
 * Everything works in human units: price = token1 per token0 after decimals, liquidity scaled so that
 * value = L * (2*sqrt(P) - sqrt(Pa) - P/sqrt(Pb)) is in token1. Money the agents talk about is in USD: the pool's quote
 * token (USDC, or the replayer's USD-like test token), which can be either token0 or token1 depending on the address
 * order. `scoreCandidate` works in token1 and converts at the edges. Time is in pool-time hours.
 *
 * Formula (issue DES-819):
 *   1. position value     V = L(2 sqrt(P) - sqrt(Pa) - P/sqrt(Pb))
 *   2. expected fees      volume/h x fee rate x (our L / active L) x in-range ratio x H
 *   3. candidates         same width, center at spot / TWAP / reference, plus hold
 *   4. expected LVR       (sigma^2 / 4) x L sqrt(P) x in-range ratio x H   (Milionis et al. 2022)
 *   5. time to exit       E[tau] ~ w^2 / sigma^2 for a centered range (driftless Brownian motion)
 *   score = fees - LVR - move cost; move only if score - hold score > max(2 x move cost, 0.1% of V)
 */

const LN_TICK_BASE = Math.log(1.0001);

export interface TokenDecimals {
  decimals0: number;
  decimals1: number;
}

/** Human price (token1 per token0) at a tick. */
export function tickToPrice(tick: number, d: TokenDecimals): number {
  return 1.0001 ** tick * 10 ** (d.decimals0 - d.decimals1);
}

/** Fractional tick for a human price. */
export function priceToTick(price: number, d: TokenDecimals): number {
  return Math.log(price / 10 ** (d.decimals0 - d.decimals1)) / LN_TICK_BASE;
}

/** On-chain liquidity (raw, as stored by v4) to the human-unit liquidity used here. */
export function humanLiquidity(raw: bigint | string, d: TokenDecimals): number {
  return Number(BigInt(raw)) / 10 ** ((d.decimals0 + d.decimals1) / 2);
}

export interface Amounts {
  amount0: number;
  amount1: number;
}

/** Token amounts a position of liquidity L holds at price P in [Pa, Pb]. */
export function positionAmounts(L: number, P: number, Pa: number, Pb: number): Amounts {
  const sp = Math.sqrt(P);
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return { amount0: L * (1 / sa - 1 / sb), amount1: 0 };
  if (P >= Pb) return { amount0: 0, amount1: L * (sb - sa) };
  return { amount0: L * (1 / sp - 1 / sb), amount1: L * (sp - sa) };
}

/** Value in token1 of one unit of liquidity in [Pa, Pb] at price P. Inside the range: 2 sqrt(P) - sqrt(Pa) - P/sqrt(Pb). */
export function valuePerLiquidity(P: number, Pa: number, Pb: number): number {
  const a = positionAmounts(1, P, Pa, Pb);
  return a.amount0 * P + a.amount1;
}

export function positionValue(L: number, P: number, Pa: number, Pb: number): number {
  return L * valuePerLiquidity(P, Pa, Pb);
}

export interface RebalanceSwap {
  /** Size of the swap valued in token1 at price P. */
  amount1: number;
  /**
   * What the vault sells, in the sold token (token0 when `zeroForOne`): the excess of that token over the new range's
   * mix. DES-816 `SwapIntent.amountIn`; the vault values it in token1 at the pool price for the tier share.
   */
  amountIn: number;
  /** true: sell token0 for token1. */
  zeroForOne: boolean;
}

/** The swap that turns the current holdings into the token mix a new range needs at price P, keeping the value. */
export function rebalanceSwap(holdings: Amounts, P: number, Pa: number, Pb: number): RebalanceSwap {
  const value = holdings.amount0 * P + holdings.amount1;
  const perL = valuePerLiquidity(P, Pa, Pb);
  if (value <= 0 || perL <= 0) return { amount1: 0, amountIn: 0, zeroForOne: false };
  const target = positionAmounts(value / perL, P, Pa, Pb);
  const delta1 = target.amount1 - holdings.amount1;
  const zeroForOne = delta1 > 0;
  return { amount1: Math.abs(delta1), amountIn: zeroForOne ? delta1 / P : -delta1, zeroForOne };
}

/**
 * Price-impact loss in token1 (excluding the pool fee) of the rebalancing swap against constant liquidity L at price
 * P. The vault swaps an exact input (`V4PoolAdapter`: `amountIn` in, whatever comes out), so the loss is the input's
 * value at P minus the output's. Assumes the swap stays inside the current liquidity band; with no liquidity the whole
 * input counts as lost.
 */
export function slippageToken1(swap: RebalanceSwap, P: number, L: number): number {
  if (!(swap.amountIn > 0)) return 0;
  const valueIn = swap.zeroForOne ? swap.amountIn * P : swap.amountIn;
  if (L <= 0) return valueIn;
  const sp = Math.sqrt(P);
  if (swap.zeroForOne) {
    // Token0 in, the price falls: 1/sqrt(P) rises by amountIn / L.
    const spAfter = 1 / (1 / sp + swap.amountIn / L);
    const out1 = L * (sp - spAfter);
    return Math.max(0, valueIn - out1);
  }
  // Token1 in, the price rises: sqrt(P) rises by amountIn / L.
  const spAfter = sp + swap.amountIn / L;
  const out0 = L * (1 / sp - 1 / spAfter);
  return Math.max(0, valueIn - out0 * P);
}

/** Which pool token is the USD-like quote. */
export type QuoteToken = "token0" | "token1";

/** USD per token1 at price P (token1 per token0), taking the quote token as one dollar. */
export function usdPerToken1(P: number, quote: QuoteToken): number {
  return quote === "token1" ? 1 : 1 / P;
}

/** Hourly realized volatility: sample standard deviation of hourly log returns. */
export function realizedVolatility(prices: readonly number[]): number {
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

/** Geometric mean price (what a Uniswap tick-accumulator TWAP measures). */
export function geometricTwap(prices: readonly number[]): number {
  const valid = prices.filter((p) => p > 0);
  if (valid.length === 0) return Number.NaN;
  return Math.exp(valid.reduce((s, p) => s + Math.log(p), 0) / valid.length);
}

export interface BacktestResult {
  ratio: number;
  /** Start points used. 0 when the history was too short and the exit-time approximation was used. */
  samples: number;
  method: "rolling-backtest" | "exit-time-approx";
}

/**
 * Share of the next `horizon` hours the price stays inside a range placed the same way relative to the price, averaged
 * over every start point in the hourly history. `lowerRatio`/`upperRatio` are the range edges divided by today's price,
 * so an off-center range (for example the current range when the price has left it) is tested as off-center.
 * Falls back to the exit-time approximation (formula 5) when fewer than `minSamples` start points exist.
 */
export function backtestInRange(
  prices: readonly number[],
  lowerRatio: number,
  upperRatio: number,
  horizon: number,
  hourlyVol: number,
  minSamples = 24,
): BacktestResult {
  const h = Math.max(1, Math.round(horizon));
  const starts = prices.length - h;
  if (starts >= minSamples) {
    let inside = 0;
    for (let i = 0; i < starts; i++) {
      const base = prices[i] as number;
      const lo = base * lowerRatio;
      const hi = base * upperRatio;
      for (let j = i + 1; j <= i + h; j++) {
        const p = prices[j] as number;
        if (p >= lo && p <= hi) inside++;
      }
    }
    return { ratio: inside / (starts * h), samples: starts, method: "rolling-backtest" };
  }
  const tau = expectedExitHours(lowerRatio, upperRatio, hourlyVol);
  return { ratio: Math.min(1, tau / h), samples: 0, method: "exit-time-approx" };
}

/**
 * Expected hours until the price leaves a range (formula 5), driftless Brownian motion in log price:
 * E[tau] = (x - a)(b - x) / sigma^2, which is w^2/sigma^2 for a centered range of log half-width w.
 * Ratios are range edges divided by the current price. 0 when the price is already outside.
 */
export function expectedExitHours(lowerRatio: number, upperRatio: number, hourlyVol: number): number {
  const a = Math.log(lowerRatio);
  const b = Math.log(upperRatio);
  if (!(a < 0 && b > 0)) return 0;
  if (hourlyVol <= 0) return Number.POSITIVE_INFINITY;
  return (-a * b) / hourlyVol ** 2;
}

/** Fees per dollar of a range relative to a wide ±10% range, both weighted by their in-range ratio. */
export function feeMultipleVsWide(P: number, Pa: number, Pb: number, inRange: number, wideInRange: number): number {
  if (inRange <= 0) return 0;
  const concentration = 1 / valuePerLiquidity(P, Pa, Pb);
  const wideConcentration = 1 / valuePerLiquidity(P, P * 0.9, P * 1.1);
  if (wideInRange <= 0) return Number.POSITIVE_INFINITY;
  return (concentration * inRange) / (wideConcentration * wideInRange);
}

export interface EconomicsInput {
  price: number;
  /** Which token is the USD-like quote; amounts in token1 are converted to USD with it. */
  quote: QuoteToken;
  /** Current position. */
  liquidity: number;
  /** Tokens held outside the position (human units). Part of the vault value; a move puts them to work. */
  idle?: Amounts;
  current: { Pa: number; Pb: number };
  /** Candidate range; equal to `current` for hold. */
  candidate: { Pa: number; Pb: number };
  hold: boolean;
  inRangeRatio: number;
  /** Active liquidity at the current tick, ours included. */
  activeLiquidity: number;
  volumePerHourUsd: number;
  feeRate: number;
  hourlyVol: number;
  horizonHours: number;
  gasUsd: number;
  /** Overrides the constant-liquidity slippage estimate (for example with a V4Quoter result), USD. */
  slippageUsd?: number;
  /**
   * The swap actually sent, when it is smaller than the one the new range's mix needs (trimmed to the vault's tier
   * share check). Same direction; the token it falls short of limits the new position.
   */
  swap?: RebalanceSwap;
  /** A move must gain this many times its cost over holding (`moveThreshold`). Default 2; the owner's calm goal 3. */
  thresholdMultiple?: number;
}

export interface Economics {
  /** Vault value, USD. */
  vaultValue: number;
  swap: RebalanceSwap & { amountUsd: number };
  gasUsd: number;
  swapFeeUsd: number;
  slippageUsd: number;
  moveCost: number;
  /** Liquidity after the move (or the current one for hold). */
  liquidity: number;
  poolShare: number;
  expectedFees: number;
  expectedLvr: number;
  score: number;
  expectedExitHours: number;
}

/**
 * Score one candidate (formula 1-4), in USD. The swap fee and slippage are paid from the vault; gas is paid by the
 * agent wallet. The position math runs in token1; `usd` converts at the end.
 */
export function scoreCandidate(input: EconomicsInput): Economics {
  const { price: P, liquidity: L, current, candidate } = input;
  const usd = usdPerToken1(P, input.quote);
  const idle = input.idle ?? { amount0: 0, amount1: 0 };
  const inPosition = positionAmounts(L, P, current.Pa, current.Pb);
  const holdings = { amount0: inPosition.amount0 + idle.amount0, amount1: inPosition.amount1 + idle.amount1 };
  // Like the vault contract: position plus idle balances.
  const vaultValue1 = holdings.amount0 * P + holdings.amount1;
  const currentInRange = P > current.Pa && P < current.Pb;
  const others = Math.max(0, input.activeLiquidity - (currentInRange ? L : 0));

  let swap: RebalanceSwap = { amount1: 0, amountIn: 0, zeroForOne: false };
  let gasUsd = 0;
  let swapFee1 = 0;
  let slippage1 = 0;
  let newLiquidity = L;
  if (!input.hold) {
    const needed = rebalanceSwap(holdings, P, candidate.Pa, candidate.Pb);
    const sent = input.swap && input.swap.zeroForOne === needed.zeroForOne ? input.swap : needed;
    swap = sent.amount1 < needed.amount1 ? sent : needed;
    gasUsd = input.gasUsd;
    swapFee1 = swap.amount1 * input.feeRate;
    slippage1 = input.slippageUsd === undefined ? slippageToken1(swap, P, others) : input.slippageUsd / usd;
    const remaining = Math.max(0, vaultValue1 - swapFee1 - slippage1);
    const perL = valuePerLiquidity(P, candidate.Pa, candidate.Pb);
    // A smaller swap than needed leaves the bought token short: the position is limited by it and the rest stays idle.
    let filled = 1;
    if (swap !== needed && perL > 0) {
      const target = positionAmounts(vaultValue1 / perL, P, candidate.Pa, candidate.Pb);
      const bought = needed.zeroForOne ? target.amount1 : target.amount0 * P;
      filled = bought > 0 ? Math.max(0, 1 - (needed.amount1 - swap.amount1) / bought) : 1;
    }
    newLiquidity = perL > 0 ? (remaining / perL) * filled : 0;
  }
  const swapFeeUsd = swapFee1 * usd;
  const slippage = slippage1 * usd;
  const moveCost = gasUsd + swapFeeUsd + slippage;
  const poolShare = others + newLiquidity > 0 ? newLiquidity / (others + newLiquidity) : 0;
  const H = input.horizonHours;
  const expectedFees = input.volumePerHourUsd * input.feeRate * poolShare * input.inRangeRatio * H;
  const expectedLvr = (input.hourlyVol ** 2 / 4) * newLiquidity * Math.sqrt(P) * input.inRangeRatio * H * usd;
  return {
    vaultValue: vaultValue1 * usd,
    swap: { ...swap, amountUsd: swap.amount1 * usd },
    gasUsd,
    swapFeeUsd,
    slippageUsd: slippage,
    moveCost,
    liquidity: newLiquidity,
    poolShare,
    expectedFees,
    expectedLvr,
    score: expectedFees - expectedLvr - moveCost,
    expectedExitHours: expectedExitHours(candidate.Pa / P, candidate.Pb / P, input.hourlyVol),
  };
}

/** Minimum gain over hold for a move: max(2 x move cost, 0.1% of the vault value). */
export function moveThreshold(moveCost: number, vaultValue: number, multiple = 2): number {
  return Math.max(multiple * moveCost, 0.001 * vaultValue);
}

/** Range of `widthTicks` centered on a (fractional) tick, snapped to the tick spacing. Width is kept exactly. */
export function centeredRange(
  centerTick: number,
  widthTicks: number,
  tickSpacing: number,
): { tickLower: number; tickUpper: number } {
  // `+ 0` turns -0 into 0 so ranges compare and serialize cleanly.
  const tickLower = Math.round((centerTick - widthTicks / 2) / tickSpacing) * tickSpacing + 0;
  return { tickLower, tickUpper: tickLower + widthTicks };
}
