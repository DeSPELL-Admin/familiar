import type { PoolOption } from "./pools.ts";

/**
 * The owner's goal. It only makes the council more careful; what a job may do alone still comes from its tier.
 */
export interface Goal {
  /** How far the vault may trail just holding: index into LOSS_LIMITS. */
  loss: number;
  /** How it should move: index into MOVE_STYLES. */
  move: number;
  /** Which token to end with: index into endChoices(). */
  end: number;
}

export const LOSS_LIMITS = [
  ["−1%", "Very careful"],
  ["−3%", "Careful"],
  ["−5%", "Relaxed"],
] as const;

export const MOVE_STYLES = [
  ["Normal", "Move when it pays"],
  ["Calm", "Fewer, wider moves"],
] as const;

export function endChoices(pool: PoolOption): [string, string][] {
  return [
    ["Don’t mind", "Best result"],
    [`Stack ${pool.token0}`, `End with more ${pool.token0}`],
    ["Keep dollars", `End with more ${pool.token1}`],
  ];
}

/** The plan's pick: −3% vs. holding · Normal · Stack SOL. */
export const DEFAULT_GOAL: Goal = { loss: 1, move: 0, end: 1 };

/** "−3% · Normal · Stack SOL" */
export function goalLine(goal: Goal, pool: PoolOption): string {
  return [LOSS_LIMITS[goal.loss]?.[0], MOVE_STYLES[goal.move]?.[0], endChoices(pool)[goal.end]?.[0]].join(" · ");
}
