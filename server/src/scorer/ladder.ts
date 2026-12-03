/**
 * The tier ladder (docs/plan.md "Tier ladder"): up slowly, down at once.
 *
 *   - Up one step when 4 of the last 5 scored moves since the vault's last tier change beat holding, never above the
 *     ceiling (the preset). Every tier change, by the record or by the owner, starts the count again, so Tier 2 and 3
 *     need "the same condition again" at the tier below.
 *   - Down one step at once when any scored move lost to holding by more than 1%, whoever set the current tier.
 *
 * Holding decisions are never scored, so they never count either way.
 */
import { type Tier, tierPolicy } from "@familiar/shared";

export const PROMOTION_WINDOW = 5;
export const PROMOTION_WINS = 4;
/** A move that did worse than holding by more than this share of the vault drops the tier one step. */
export const DEMOTION_LOSS = 0.01;

export interface LadderResult {
  meetingId: string;
  /** Result minus "had we held", as a share of the vault's value. */
  vsHold: number;
}

export type LadderStep =
  | { kind: "stay"; reason: string }
  | { kind: "up" | "down"; from: Tier; to: Tier; reason: string; meetings: string[] };

/** `window`: the scored moves since the last tier change, oldest first, ending with `latest`. */
export function ladderStep(input: {
  tier: Tier;
  ceiling: Tier;
  latest: LadderResult;
  window: LadderResult[];
}): LadderStep {
  const { tier, ceiling, latest } = input;
  if (latest.vsHold < -DEMOTION_LOSS) {
    if (tier === 0) return { kind: "stay", reason: `${lost(latest)}, but the vault is already at Tier 0` };
    const to = (tier - 1) as Tier;
    return {
      kind: "down",
      from: tier,
      to,
      reason: `${lost(latest)}, more than 1%, so the tier drops one step to Tier ${to}`,
      meetings: [latest.meetingId],
    };
  }
  const last = input.window.slice(-PROMOTION_WINDOW);
  const wins = last.filter((r) => r.vsHold > 0).length;
  if (last.length < PROMOTION_WINDOW) {
    return { kind: "stay", reason: `${last.length} of ${PROMOTION_WINDOW} scored moves since the last tier change` };
  }
  if (wins < PROMOTION_WINS) {
    return { kind: "stay", reason: `${wins} of the last ${PROMOTION_WINDOW} scored moves beat holding` };
  }
  if (tier >= ceiling) {
    return {
      kind: "stay",
      reason: `${wins} of the last ${PROMOTION_WINDOW} scored moves beat holding, but Tier ${tier} is at the ceiling (Tier ${ceiling})`,
    };
  }
  const to = (tier + 1) as Tier;
  return {
    kind: "up",
    from: tier,
    to,
    reason:
      `${wins} of the last ${PROMOTION_WINDOW} scored moves beat holding (${last.map((r) => signedPercent(r.vsHold)).join(", ")}), ` +
      `so the tier rises one step to Tier ${to}: the agents may move up to ${percent(tierPolicy(to).share)} of the vault alone`,
    meetings: last.map((r) => r.meetingId),
  };
}

function lost(r: LadderResult): string {
  return `A move did ${percent(-r.vsHold)} worse than holding`;
}

export function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

export function signedPercent(ratio: number): string {
  return `${ratio >= 0 ? "+" : "-"}${percent(Math.abs(ratio))}`;
}
