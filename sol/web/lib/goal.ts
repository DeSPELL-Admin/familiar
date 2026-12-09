import type { MeetingSummary, SignatureRequest } from "./api-types.ts";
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

// --------------------------------------------------------------------------------------------- the goal on a live vault

/**
 * The vault against just holding, as the position card shows it: a dash while the agent can't measure it yet
 * (`vsHold` null, before two meetings), no sign or colour when it rounds to 0.0%.
 */
export function vsHoldView(vsHold: number | null | undefined): { text: string; tone: "neutral" | "pos" | "neg" } {
  if (vsHold === null || vsHold === undefined || !Number.isFinite(vsHold)) return { text: "—", tone: "neutral" };
  const s = `${(Math.abs(vsHold) * 100).toFixed(1)}%`;
  if (s === "0.0%") return { text: s, tone: "neutral" };
  return vsHold < 0 ? { text: `−${s}`, tone: "neg" } : { text: `+${s}`, tone: "pos" };
}

/** A meeting the goal check called (the vault reached the owner's limit against just holding). */
export function wakeLabel(wake: MeetingSummary["wake"]): string | null {
  return wake.reason === "goal" ? "Goal check" : null;
}

/**
 * The red line on a signature card. The agent's own owner-only reasons get a sentence; the vault program's errors
 * (OverTierLimit, WidthNeedsOwner …) keep their names, as the program says them.
 */
export function requestReasonText(reason: SignatureRequest["reason"]): string {
  if (reason === "GoalLimit") return "At your goal limit — needs your signature";
  if (reason === "Depeg") return "JitoSOL is off its pool ratio — needs your signature";
  return reason;
}

/** The note under it: what the tier would allow, or why the tier doesn't matter here. */
export function requestLimitNote(
  r: Pick<SignatureRequest, "reason" | "sizeUsd" | "limitUsd">,
  usd: (n: number) => string,
): string {
  if (r.reason === "GoalLimit")
    return `Size ${usd(r.sizeUsd)} · at your goal limit every on-chain move waits for you, whatever the tier`;
  return `Size ${usd(r.sizeUsd)} · the tier allows ${usd(r.limitUsd)} alone`;
}
