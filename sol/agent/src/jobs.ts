/**
 * Per-job tier limits (SPEC "일마다 따로 Tier"). The vault program holds the same table and enforces it; the agent checks
 * it first so an over-limit action becomes a signature request instead of a failed transaction.
 *
 *   LP range   Tier 0/1/2/3: moves up to 0/10/25/50% of the vault alone, then waits —/30/15/5 min. The share measures
 *              the move's swap; a move without one (the agent's, DES-965) is held instead by how far it shifts the
 *              range: at most 0/1/2/4 range widths.
 *   Rebalance  Tier 0/1/2/3: swaps up to 0/10/25/50% of the vault alone.
 *   Hedge      Tier 0/1/2/3: a paper short up to 0/25/50/75% of the LP's SOL delta. Paper only: no order is sent.
 *   LST        Tier 0/1/2/3: stakes up to 0/5/10/20% of the vault alone.
 *
 * A narrower range width always needs the owner, at any tier. Lowering anything is always allowed.
 */
import type { Job, ProgramErrorName, Tier } from "./types.ts";

export interface JobPolicy {
  /** Share of the base (vault value, or the LP delta for the hedge) the agents may act on alone, by tier. */
  share: readonly [number, number, number, number];
  /** What `share` is a share of. */
  base: "vault" | "lp-delta";
  /** Minutes the job waits after an action, by tier; null = no wait (or no action at that tier). */
  cooldownMin: readonly [number | null, number | null, number | null, number | null];
  /** Paper jobs never send a transaction; their actions are recorded and scored only. */
  paper: boolean;
}

export const POLICIES: Record<Job, JobPolicy> = {
  lp: { share: [0, 0.1, 0.25, 0.5], base: "vault", cooldownMin: [null, 30, 15, 5], paper: false },
  rebalance: { share: [0, 0.1, 0.25, 0.5], base: "vault", cooldownMin: [null, null, null, null], paper: false },
  hedge: { share: [0, 0.25, 0.5, 0.75], base: "lp-delta", cooldownMin: [null, null, null, null], paper: true },
  lst: { share: [0, 0.05, 0.1, 0.2], base: "vault", cooldownMin: [null, null, null, null], paper: false },
};

/** How far the agent may shift the LP range per move, in range widths, by tier (the program's LP_SHIFT_MULTIPLE). */
export const LP_SHIFT_WIDTHS: readonly [number, number, number, number] = [0, 1, 2, 4];

export function shareAt(job: Job, tier: Tier): number {
  return POLICIES[job].share[tier];
}

export interface LimitInput {
  job: Job;
  tier: Tier;
  paused: boolean;
  /** Vault value in USD (for vault-based jobs) or the LP's SOL delta (for the hedge). */
  base: number;
  /** Size of the action in the same unit as `base`. */
  size: number;
  /** The action narrows the LP range width. */
  narrowsWidth?: boolean;
  /** An LP move's shift, in range widths (checked against LP_SHIFT_WIDTHS). */
  shiftWidths?: number;
  /** When the job's wait at its tier ends (the vault's `readyAt`; null: no wait), and now. */
  readyAt: string | null;
  now: string;
  /** The CoinGecko reference is too old to trust. */
  referenceStale?: boolean;
  /** The action only reduces risk (smaller hedge, unstake back to SOL): allowed at any tier. */
  reducesOnly?: boolean;
  /** A close of the LP position (DES-991): no size, only the tier (1 or more) and the wait. */
  closing?: boolean;
}

export type LimitCheck =
  | { ok: true; limit: number }
  | { ok: false; limit: number; error: ProgramErrorName; detail: string; waitUntil?: string };

/**
 * The same check the vault program makes for an agent-signed action. Order matters and follows the program: paused,
 * width, stale reference, size, then the wait.
 */
export function checkLimits(input: LimitInput): LimitCheck {
  const policy = POLICIES[input.job];
  const limit = policy.share[input.tier] * input.base;
  if (input.paused) return { ok: false, limit, error: "AgentPaused", detail: "The owner paused the agents" };
  if (input.narrowsWidth) {
    return { ok: false, limit, error: "WidthNeedsOwner", detail: "A narrower range width always needs the owner" };
  }
  if (input.referenceStale && !input.reducesOnly) {
    return { ok: false, limit, error: "StaleReference", detail: "The CoinGecko reference price is too old" };
  }
  if (input.reducesOnly) return { ok: true, limit };
  // The program counts the shift in ticks; a hair of slack keeps float rounding of whole widths on the right side.
  const maxShift = input.job === "lp" ? LP_SHIFT_WIDTHS[input.tier] : Number.POSITIVE_INFINITY;
  if (input.tier !== 0 && input.shiftWidths !== undefined && !(input.shiftWidths <= maxShift + 1e-6)) {
    return {
      ok: false,
      limit,
      error: "OverTierLimit",
      detail: `lp Tier ${input.tier} shifts the range ${maxShift} width(s) alone; this is ${round(input.shiftWidths)}`,
    };
  }
  if (input.closing && input.tier === 0) {
    return { ok: false, limit, error: "OverTierLimit", detail: "lp Tier 0 never closes the position alone" };
  }
  if (!(input.size <= limit) || input.tier === 0) {
    return {
      ok: false,
      limit,
      error: "OverTierLimit",
      detail: `${input.job} Tier ${input.tier} allows ${round(limit)} alone; this is ${round(input.size)}`,
    };
  }
  if (input.readyAt !== null && Date.parse(input.now) < Date.parse(input.readyAt)) {
    const waitUntil = new Date(Date.parse(input.readyAt)).toISOString();
    return {
      ok: false,
      limit,
      error: "CooldownActive",
      detail: `${input.job} Tier ${input.tier} waits after an action, until ${waitUntil}`,
      waitUntil,
    };
  }
  return { ok: true, limit };
}

/**
 * The default wait's end for a job at a tier: lastActionAt plus the tier's cooldown from POLICIES. The chain's vault
 * stores its own (the owner can change it) and the adapter reads that; the demo program and the scorer's estimate
 * right after a raise use this.
 */
export function defaultReadyAt(job: Job, tier: Tier, lastActionAt: string | null): string | null {
  const wait = POLICIES[job].cooldownMin[tier];
  if (wait === null || wait === undefined || lastActionAt === null) return null;
  return new Date(Date.parse(lastActionAt) + wait * 60_000).toISOString();
}

function round(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : String(n);
}
