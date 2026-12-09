/**
 * The vault's goal against just holding (DES-965). The goal only makes the council more careful, as on the ETH
 * version: near the limit Nyx warns and the meeting keeps the figure as a fact; at the limit every on-chain move
 * (range move, rebalancing swap, staking) waits for the owner's signature instead of going alone, and no tier is
 * raised. Steps that only make the vault smaller (an unstake back to SOL) and the paper hedge go on. Crossing either
 * line wakes the council ("goal").
 *
 * The limit is the adapter's −3%: the chain keeps no goal, and the goal picked in the new-vault flow is not stored
 * yet (decided by t15z, DES-965).
 */

/** Share of the limit used at which Nyx warns and the council wakes. */
export const GOAL_WAKE_AT = 0.8;
export type GoalState = "ok" | "near" | "over";

/** The goal now, or why it is not known (`why` is null when there is a status). */
export type GoalReading = { status: GoalStatus; why: null } | { status: null; why: string };

export interface GoalStatus {
  /** Vault over just holding, minus 1: −0.008 = 0.8% behind. */
  vsHold: number;
  /** The limit, negative: −0.03 = 3% behind. */
  maxBehindHold: number;
  /** Loss as a share of the limit: max(0, −vsHold) / −maxBehindHold. 0.8 warns, 1 asks the owner first. */
  used: number;
  state: GoalState;
}

export function goalStatusOf(vsHold: number, maxBehindHold: number): GoalStatus | null {
  if (!Number.isFinite(vsHold) || !(maxBehindHold < 0)) return null;
  const used = Math.max(0, -vsHold) / -maxBehindHold;
  const state: GoalState = used >= 1 ? "over" : used >= GOAL_WAKE_AT ? "near" : "ok";
  return { vsHold, maxBehindHold, used, state };
}

/** "−3%" for −0.03, with a real minus sign as on the screen. */
export function formatLimit(maxBehindHold: number): string {
  return `−${Number((-maxBehindHold * 100).toFixed(2))}%`;
}

export function goalDetail(goal: GoalStatus): string {
  const behind = Math.max(0, -goal.vsHold) * 100;
  return `goal: ${behind.toFixed(2)}% behind holding, ${Math.round(goal.used * 100)}% of the ${formatLimit(goal.maxBehindHold)} limit`;
}
