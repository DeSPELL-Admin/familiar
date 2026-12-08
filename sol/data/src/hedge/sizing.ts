/**
 * hedge_paper sizing (DES-967): how big the LP's paper short should be, and which trigger moved it.
 *
 * The short covers the SOL inside the LP position only (its delta: a concentrated position's value changes by its SOL
 * amount per dollar of price). Idle SOL and JitoSOL are not covered. Nothing is traded: the size is a paper number.
 *
 *   target  = owner's target ratio x delta, never above the Hedge Tier cap (0 / 25 / 50 / 75% of delta)
 *   resize when (first match names the trigger):
 *     unwind        the owner turned the hedge off                         -> 0
 *     out-of-range  price below the range (all SOL)                        -> cap
 *                   price above the range (no SOL)                         -> 0
 *     risk-signal   a risk signal is up                                    -> cap (the cap itself is never raised)
 *     funding       funding costs the short more than 0.05% a day          -> half the target
 *     after-move    the LP range was just moved                            -> target
 *     drift         the short is more than 10% off what it should be       -> target
 *   A state trigger (unwind, out-of-range, risk-signal, funding) only resizes when the short is more than 10% off its
 *   size, so a meeting in the same state does not trade again. after-move always resizes.
 *   Funding has a band so it does not flip: a short already at half stays at half until funding against it falls below
 *   half the limit (0.025% a day).
 *
 * The owner's manual "Hedge now" may ask for more than the cap: that needs the owner's signature. Shrinking never does.
 * While the owner's size is in force (`manualSol`) the automatic triggers leave it alone, except turning the hedge off
 * and the price going above the range (no SOL left to cover, so the short closes).
 */

/** Hedge Tier caps, as a share of LP delta: Tier 0 hedges nothing, Tier 3 up to 75%. */
export const HEDGE_TIER_CAPS = [0, 0.25, 0.5, 0.75] as const;
export type HedgeTier = 0 | 1 | 2 | 3;

/** Resize when the short is more than this far off its size (trigger ②). */
export const HEDGE_DRIFT_LIMIT = 0.1;
/** Funding against the short above this per day halves the hedge (trigger ④). */
export const FUNDING_AGAINST_DAILY_LIMIT = 0.0005;

/** Same names as the agent's HedgeTrigger (sol/agent types.ts). */
export type HedgeTrigger = "after-move" | "drift" | "out-of-range" | "funding" | "risk-signal" | "unwind";

export interface HedgeState {
  /** SOL in the LP position. */
  deltaSol: number;
  /** The paper short now, SOL. */
  shortSol: number;
  /** Owner's target, a share of delta (0.25). */
  targetRatio: number;
  /** Owner's switch. */
  on: boolean;
  tier: HedgeTier;
  /** Our pool's price and the LP range, USDC per SOL. */
  price: number;
  range: { lower: number; upper: number };
  /** Funding per hour as a ratio, positive = longs pay shorts (sol/data PerpSummary.fundingHourly); null if unknown. */
  fundingHourly: number | null;
  /** The LP range was moved in this meeting (trigger ①). */
  justMoved: boolean;
  /** A risk signal is up (trigger ⑤). */
  riskSignal: boolean;
  /** The owner's "Hedge now" size while it is in force (signed when above the cap); null or absent = automatic. */
  manualSol?: number | null;
}

export interface HedgeSizing {
  deltaSol: number;
  shortSol: number;
  targetRatio: number;
  /** The Tier cap in SOL: cap share x delta. */
  capSol: number;
  /** min(target ratio, cap share) x delta: the size with no trigger in play. */
  targetSol: number;
  /** What the short should be now. */
  desiredSol: number;
  /** The short after this meeting: `desiredSol` when it resizes, else unchanged. */
  nextShortSol: number;
  trigger: HedgeTrigger | null;
  resize: boolean;
  /** Funding against the short per day, ratio (positive = the short pays); 0 when unknown. */
  fundingAgainstDaily: number;
  outOfRange: "below" | "above" | null;
  justMoved: boolean;
  /** Always false for the automatic sizing: it stays within the cap. */
  needsSignature: boolean;
  paper: true;
}

/** Funding against a short per day: shorts pay when funding is negative. */
export function fundingAgainstDaily(fundingHourly: number | null): number {
  return fundingHourly === null ? 0 : -fundingHourly * 24;
}

export function capShare(tier: HedgeTier): number {
  return HEDGE_TIER_CAPS[tier];
}

export function outOfRangeSide(price: number, range: { lower: number; upper: number }): "below" | "above" | null {
  if (price < range.lower) return "below";
  if (price > range.upper) return "above";
  return null;
}

/** More than HEDGE_DRIFT_LIMIT off `desired` (any short counts as off when the desired size is 0). */
export function isOff(current: number, desired: number): boolean {
  if (desired <= 0) return current > 1e-9;
  return Math.abs(current - desired) / desired > HEDGE_DRIFT_LIMIT;
}

/** The short sits at the halved target (within the drift limit), i.e. the funding rule already halved it. */
function isHalved(shortSol: number, targetSol: number): boolean {
  return targetSol > 0 && !isOff(shortSol, targetSol / 2);
}

export function sizeHedge(state: HedgeState): HedgeSizing {
  const delta = Math.max(0, state.deltaSol);
  const capSol = capShare(state.tier) * delta;
  const targetSol = Math.min(Math.max(0, state.targetRatio), capShare(state.tier)) * delta;
  const against = fundingAgainstDaily(state.fundingHourly);
  const side = outOfRangeSide(state.price, state.range);

  let desiredSol = targetSol;
  let stateTrigger: HedgeTrigger | null = null;
  if (!state.on) {
    desiredSol = 0;
    stateTrigger = "unwind";
  } else if (side === "above") {
    desiredSol = 0;
    stateTrigger = "out-of-range";
  } else if (state.manualSol !== undefined && state.manualSol !== null) {
    desiredSol = Math.max(0, state.manualSol);
  } else if (side === "below") {
    desiredSol = capSol;
    stateTrigger = "out-of-range";
  } else if (state.riskSignal) {
    desiredSol = capSol;
    stateTrigger = "risk-signal";
  } else if (
    against > FUNDING_AGAINST_DAILY_LIMIT ||
    (against > FUNDING_AGAINST_DAILY_LIMIT / 2 && isHalved(state.shortSol, targetSol))
  ) {
    desiredSol = targetSol / 2;
    stateTrigger = "funding";
  }

  const off = isOff(state.shortSol, desiredSol);
  let trigger: HedgeTrigger | null = null;
  if (state.justMoved && state.on) trigger = stateTrigger ?? "after-move";
  else if (off) trigger = stateTrigger ?? "drift";
  const resize = trigger !== null && Math.abs(state.shortSol - desiredSol) > 1e-9;

  return {
    deltaSol: delta,
    shortSol: state.shortSol,
    targetRatio: state.targetRatio,
    capSol,
    targetSol,
    desiredSol,
    nextShortSol: resize ? desiredSol : state.shortSol,
    trigger: resize ? trigger : null,
    resize,
    fundingAgainstDaily: against,
    outOfRange: side,
    justMoved: state.justMoved,
    needsSignature: false,
    paper: true,
  };
}

/** The owner's "Hedge now" to `toSol`: above the Tier cap it needs the owner's signature; shrinking never does. */
export function manualHedge(
  state: Pick<HedgeState, "deltaSol" | "shortSol" | "tier">,
  toSol: number,
): { toSol: number; capSol: number; needsSignature: boolean } {
  const capSol = capShare(state.tier) * Math.max(0, state.deltaSol);
  const size = Math.max(0, toSol);
  return { toSol: size, capSol, needsSignature: size > capSol + 1e-9 && size > state.shortSol };
}
