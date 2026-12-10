import type { MeetingSummary, OwnerGoal, SignatureRequest, VaultView } from "./api-types.ts";
import { signedPct } from "./format.ts";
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

/** The goal as the agent saves it (POST /vaults/<vault>/goal): the picks' indices turned into its values. */
export function goalBody(goal: Goal): Omit<OwnerGoal, "setAt"> {
  return {
    maxBehindHold: ([-0.01, -0.03, -0.05] as const)[goal.loss] ?? -0.03,
    move: (["normal", "calm"] as const)[goal.move] ?? "normal",
    end: (["any", "base", "usd"] as const)[goal.end] ?? "any",
  };
}

// --------------------------------------------------------------------------------------------- the goal on a live vault

/** " (default)" after the limit when the owner saved no goal and the agent uses its own −3%; "" otherwise. */
export function goalSourceNote(goal: Pick<VaultView["goal"], "source">): string {
  return goal.source === "default" ? " (default)" : "";
}

/** Why the position card shows a dash for vs. just holding: the agent sends null until it can measure it. */
export const VS_HOLD_UNKNOWN = "Not measured yet: the agent needs two meetings and the vault's deposits to compare";

/**
 * The vault against just holding, as the position card shows it: a dash while the agent can't measure it yet
 * (`vsHold` null), no sign or colour when it rounds to 0.0%.
 */
export function vsHoldView(vsHold: number | null | undefined): { text: string; tone: "neutral" | "pos" | "neg" } {
  if (vsHold === null || vsHold === undefined || !Number.isFinite(vsHold)) return { text: "—", tone: "neutral" };
  const text = signedPct(vsHold, 1);
  if (!/[+−]/.test(text)) return { text, tone: "neutral" };
  return { text, tone: vsHold < 0 ? "neg" : "pos" };
}

/** A meeting the goal check called (the vault reached the owner's limit against just holding). */
export function wakeLabel(wake: MeetingSummary["wake"]): string | null {
  return wake.reason === "goal" ? "Goal check" : null;
}

/**
 * The red line on a signature card. The agent's own owner-only reasons get a sentence; the vault program's errors
 * (OverTierLimit, WidthNeedsOwner …) keep their names, as the program says them. A paper hedge asks for an approval,
 * not a signature.
 */
export function requestReasonText(
  reason: SignatureRequest["reason"],
  paper = false,
  choice?: SignatureRequest["choice"],
): string {
  const ask = paper ? "needs your approval" : "needs your signature";
  if (reason === "OwnerRaise" && choice?.kind === "set_tier") {
    return `You asked to raise ${RAISE_JOB[choice.job]} from Tier ${choice.from} to Tier ${choice.tier} — ${ask}`;
  }
  if (reason === "GoalLimit") return `At your goal limit — ${ask}`;
  if (reason === "Depeg") return `JitoSOL is off its pool ratio — ${ask}`;
  if (reason === "AgentPaused") return `The council is paused — ${ask}`;
  return reason;
}

/** A job as the owner's raise names it (DES-1014). */
const RAISE_JOB: Record<SignatureRequest["job"], string> = {
  lp: "LP",
  rebalance: "Rebalance",
  hedge: "Hedge",
  lst: "LST",
};

/** A distance in range widths: one decimal at most ("2.5 widths", "1 width"). */
function widths(n: number): string {
  const v = Number(n.toFixed(1));
  return `${v} ${v === 1 ? "width" : "widths"}`;
}

/**
 * The note under it: what the tier would allow, or, for the agent's owner-only reasons, that the tier doesn't matter.
 * An LP move without a swap has size $0: it is held back by how far it shifts the range (`shift`), so the note says that.
 */
export function requestLimitNote(
  r: Pick<SignatureRequest, "reason" | "sizeUsd" | "limitUsd" | "shift"> & { choice?: SignatureRequest["choice"] },
  usd: (n: number) => string,
  paper = false,
): string {
  // The owner's own raise moves no money (size and limit are 0): it gives the agent more room on that job.
  if (r.reason === "OwnerRaise") {
    const job = r.choice?.kind === "set_tier" ? RAISE_JOB[r.choice.job] : "this job";
    return `Gives the agent more room on ${job} · only the vault’s owner can raise a tier`;
  }
  const size = r.shift ? `Shifts the range ${widths(r.shift.widths)}` : `Size ${usd(r.sizeUsd)}`;
  if (r.reason === "GoalLimit")
    return paper
      ? `${size} · at your goal limit every move waits for you, whatever the tier`
      : `${size} · at your goal limit every on-chain move waits for you, whatever the tier`;
  if (r.reason === "Depeg")
    return `${size} · while JitoSOL is off its pool ratio this waits for you, whatever the tier`;
  // Paused (DES-1027): the program refuses every agent-signed move, so the tier allows nothing alone.
  if (r.reason === "AgentPaused")
    return `${size} · while the council is paused every move waits for you, whatever the tier`;
  return `${size} · the tier allows ${r.shift ? widths(r.shift.allowed) : usd(r.limitUsd)} alone`;
}
