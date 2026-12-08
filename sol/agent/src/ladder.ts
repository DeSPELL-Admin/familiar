/**
 * The tier ladder, one per job: up slowly, down at once (SPEC "오르기·내리기").
 *
 *   - Up one step when 4 of the job's last 5 scored results since its last tier change beat the job's baseline,
 *     never above the owner's cap. Every change of that job's tier (by results or by the owner) restarts its count.
 *   - Down one step at once when a single result lost to the baseline by more than 1% of the vault. No vote.
 *
 * Baselines: LP = keep the range, Rebalance = no swap, Hedge = the unhedged LP, LST = plain SOL.
 * Each job climbs on its own record: a good LP record never raises the hedge.
 */
import type { JobTier, ScoredResult, Tier } from "./types.ts";

export const PROMOTION_WINDOW = 5;
export const PROMOTION_WINS = 4;
export const DEMOTION_LOSS = 0.01;

export type LadderStep =
  | { kind: "stay"; reason: string }
  | { kind: "up" | "down"; from: Tier; to: Tier; reason: string; results: ScoredResult[] };

/**
 * `window`: this job's scored results since its last tier change, oldest first, ending with `latest`.
 */
export function ladderStep(current: JobTier, latest: ScoredResult, window: readonly ScoredResult[]): LadderStep {
  const { tier, cap } = current;
  if (latest.vsBaseline < -DEMOTION_LOSS) {
    if (tier === 0) return { kind: "stay", reason: `${lost(latest)}, but ${current.job} is already at Tier 0` };
    const to = (tier - 1) as Tier;
    return {
      kind: "down",
      from: tier,
      to,
      reason: `${lost(latest)}, more than 1%, so ${current.job} drops one step to Tier ${to}`,
      results: [latest],
    };
  }
  const last = window.slice(-PROMOTION_WINDOW);
  if (last.length < PROMOTION_WINDOW) {
    return { kind: "stay", reason: `${last.length} of ${PROMOTION_WINDOW} scored results since the last tier change` };
  }
  const wins = last.filter((r) => r.vsBaseline > 0).length;
  if (wins < PROMOTION_WINS) {
    return { kind: "stay", reason: `${wins} of the last ${PROMOTION_WINDOW} results beat the baseline` };
  }
  if (tier >= cap) {
    return {
      kind: "stay",
      reason: `${wins} of the last ${PROMOTION_WINDOW} results beat the baseline, but Tier ${tier} is the cap`,
    };
  }
  const to = (tier + 1) as Tier;
  return {
    kind: "up",
    from: tier,
    to,
    reason: `${wins} of the last ${PROMOTION_WINDOW} results beat the baseline (${last.map((r) => signedPercent(r.vsBaseline)).join(", ")}), so ${current.job} rises to Tier ${to}`,
    results: last,
  };
}

function lost(r: ScoredResult): string {
  return `${r.job} did ${percent(-r.vsBaseline)} worse than its baseline`;
}

export function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

export function signedPercent(ratio: number): string {
  return `${ratio >= 0 ? "+" : "-"}${percent(Math.abs(ratio))}`;
}
