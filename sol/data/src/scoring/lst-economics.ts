/**
 * lst_economics (DES-964): idle SOL into JitoSOL, against holding plain SOL (the LST job's baseline).
 *
 *   score = staking yield over the idle days - unstake cost (0.1%) - depeg loss
 *   break-even days = unstake cost / daily yield, with daily yield = ln(1 + APY) / 365
 *
 * The APY is the trend of CoinGecko's 30-day JitoSOL/SOL ratio (lst.ts, about 3.7% a year on 2026-12-08), not the 7.2%
 * the design used. The idle days are how long the SOL is expected to sit: the expected time until the price leaves
 * the current range (formula 5), when the next move takes it back. The depeg loss is the market ratio's discount to
 * the stake pool's own ratio, which only the caller can read (sol/devnet); without it the loss is 0 and `depegKnown`
 * is false.
 */

export interface LstInput {
  /** SOL outside the LP, not staked. */
  idleSol: number;
  /** JitoSOL held. */
  jitoSolHeld: number;
  /** SOL the LP needs back now (0 if none). */
  needSol: number;
  /** Staking yield per year, compounded (LstRatio.apy). */
  apy: number;
  /** SOL per JitoSOL on the market (LstRatio.last.ratio). */
  marketRatio: number;
  /** SOL per JitoSOL in the stake pool account; null when it could not be read. */
  poolRatio: number | null;
  /** Instant unstake cost, ratio. Default 0.001. */
  unstakeCost?: number;
  expectedIdleDays: number;
  solPriceUsd: number;
}

export interface LstEconomics {
  idleSol: number;
  needSol: number;
  jitoSolHeld: number;
  apy: number;
  unstakeCost: number;
  expectedIdleDays: number;
  marketRatio: number;
  /** ln(1 + apy) / 365. */
  dailyYield: number;
  /** unstakeCost / dailyYield; Infinity when the yield is not positive. */
  breakevenDays: number;
  /** SOL that can be staked: idle SOL minus what the LP needs back now. */
  stakeableSol: number;
  /** Over the expected idle days, in SOL, for staking `stakeableSol`. */
  yieldSol: number;
  unstakeCostSol: number;
  depegLossSol: number;
  scoreSol: number;
  scoreUsd: number;
  /** Market ratio below the pool ratio, ratio (positive = JitoSOL trades at a discount); null without a pool ratio. */
  depeg: number | null;
  depegKnown: boolean;
  /** Idle days beat break-even and the score is positive. */
  worthIt: boolean;
  estimate: true;
}

export const DEFAULT_UNSTAKE_COST = 0.001;

export function lstEconomics(input: LstInput): LstEconomics {
  const unstakeCost = input.unstakeCost ?? DEFAULT_UNSTAKE_COST;
  const dailyYield = input.apy > 0 ? Math.log1p(input.apy) / 365 : 0;
  const breakevenDays = dailyYield > 0 ? unstakeCost / dailyYield : Number.POSITIVE_INFINITY;
  const days = Math.max(0, input.expectedIdleDays);
  // SOL the LP needs back now is not idle: only the rest can be staked.
  const sol = Math.max(0, input.idleSol - Math.max(0, input.needSol));
  const yieldSol = sol * Math.expm1(dailyYield * days);
  const unstakeCostSol = sol * unstakeCost;
  const depeg =
    input.poolRatio !== null && input.poolRatio > 0 ? (input.poolRatio - input.marketRatio) / input.poolRatio : null;
  const depegLossSol = sol * Math.max(0, depeg ?? 0);
  const scoreSol = yieldSol - unstakeCostSol - depegLossSol;
  return {
    idleSol: input.idleSol,
    needSol: input.needSol,
    jitoSolHeld: input.jitoSolHeld,
    apy: input.apy,
    unstakeCost,
    expectedIdleDays: days,
    marketRatio: input.marketRatio,
    dailyYield,
    breakevenDays,
    stakeableSol: sol,
    yieldSol,
    unstakeCostSol,
    depegLossSol,
    scoreSol,
    scoreUsd: scoreSol * input.solPriceUsd,
    depeg,
    depegKnown: depeg !== null,
    worthIt: sol > 0 && days > breakevenDays && scoreSol > 0,
    estimate: true,
  };
}
