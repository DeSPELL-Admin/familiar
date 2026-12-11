import type { Job as JobKey, Tier } from "./api-types.ts";
import { fineUsd, fmt } from "./format.ts";
import { type LstFigures, lstLine } from "./lst.ts";
import { hasSol, type PoolOption } from "./pools.ts";

/**
 * The council's jobs and how far each may go alone (its tier). The owner picks a ceiling per job; every job starts at
 * Tier 0 and climbs on its own results. The vault program holds the same limits on-chain.
 *
 * - LP range: moves the range; Tier 0/1/2/3 = 0/10/25/50% of the vault per move.
 * - LP hedge (paper): protects the LP; a paper short of 0/25/50/75% of the LP's delta. Never sent to a perp venue.
 * - Rebalance: swaps back toward 50 / 50; 0/10/25/50% of the vault per swap.
 * - LST: stakes idle SOL as JitoSOL; 0/5/10/20% of the vault alone. Only in a pool that holds SOL.
 */

export type { JobKey, Tier };
export const TIERS: readonly Tier[] = [0, 1, 2, 3];

export interface Job {
  key: JobKey;
  /** The name on the autonomy card. */
  name: string;
  /** The short name in summaries ("LP ≤ T2"). */
  short: string;
  /** The name in the right column's step list. */
  side: string;
  /** What it does, one line. */
  what(pool: PoolOption, lst: LstFigures): string;
  /** Share of the vault it may move alone per tier (LP, Rebalance, LST). */
  share?: readonly [number, number, number, number];
  /** Percent of the LP's delta per tier (the paper hedge). */
  pctOfDelta?: readonly [number, number, number, number];
  unit: string;
  /** Indented under the LP: it protects the LP rather than standing alone. */
  sub?: boolean;
  /** Calculated only, never executed. */
  paper?: boolean;
  /** Can be switched off on the card. */
  toggle?: boolean;
  /** What it is scored against (the rule pills). */
  baseline: string;
  /** The job's `what` quotes market numbers (the LST job: JitoSOL yield); their stamp draws the source tag. */
  quotesMarket?: boolean;
}

export const JOBS: readonly Job[] = [
  {
    key: "lp",
    name: "LP range",
    short: "LP",
    side: "LP",
    what: () => "Moves your range",
    share: [0, 0.1, 0.25, 0.5],
    unit: "per move",
    baseline: "LP vs. leaving the range",
  },
  {
    key: "hedge",
    name: "Protect this LP with a paper hedge",
    short: "LP hedge",
    side: "Hedge",
    what: (p) =>
      `Paper short against the ${p.token0} in your LP. Re-sizes on its own as the LP changes; halved when funding gets expensive. Never sent to a perp venue`,
    pctOfDelta: [0, 25, 50, 75],
    unit: "of LP delta",
    sub: true,
    paper: true,
    toggle: true,
    baseline: "LP hedge vs. unhedged LP",
  },
  {
    key: "rebalance",
    name: "Rebalance",
    short: "Rebalance",
    side: "Rebalance",
    what: () => "Swaps back toward 50 / 50",
    share: [0, 0.1, 0.25, 0.5],
    unit: "per swap",
    baseline: "Rebalance vs. not swapping",
  },
  {
    key: "lst",
    name: "Stake idle SOL (JitoSOL)",
    short: "LST",
    side: "LST",
    what: (_p, lst) => lstLine(lst),
    share: [0, 0.05, 0.1, 0.2],
    unit: "alone",
    toggle: true,
    baseline: "LST vs. holding SOL",
    quotesMarket: true,
  },
];

/** The jobs a pool has: LST only where there is SOL to stake. */
export function jobsFor(pool: PoolOption): Job[] {
  return JOBS.filter((j) => j.key !== "lst" || hasSol(pool));
}

export type Ceilings = Record<JobKey, Tier>;
export type JobSwitches = { hedge: boolean; lst: boolean };

/** The plan's starting picks: LP ≤ T2, hedge ≤ T1, Rebalance ≤ T1, LST ≤ T2, hedge and LST on. */
export const DEFAULT_CEILINGS: Ceilings = { lp: 2, hedge: 1, rebalance: 1, lst: 2 };
export const DEFAULT_SWITCHES: JobSwitches = { hedge: true, lst: true };

export function jobOn(job: Job, switches: JobSwitches): boolean {
  if (job.key === "hedge") return switches.hedge;
  if (job.key === "lst") return switches.lst;
  return true;
}

/** What a tier lets a job do alone, as the tier button says it: "$250", "25%". */
export function tierAmount(job: Job, tier: Tier, vaultValue: number): string {
  if (job.pctOfDelta) return `${job.pctOfDelta[tier]}%`;
  const share = job.share?.[tier] ?? 0;
  // A small vault keeps its cents, so its tiers don't read $0 / $1 / $1 (DES-1034).
  return fineUsd(vaultValue * share, 0);
}

/** "LP ≤ T2 · LP hedge (paper) ≤ T1 · Rebalance ≤ T1 · LST ≤ T2", or "… · LP hedge off". */
export function ceilingLine(pool: PoolOption, ceilings: Ceilings, switches: JobSwitches): string {
  return jobsFor(pool)
    .map((j) =>
      jobOn(j, switches) ? `${j.short}${j.paper ? " (paper)" : ""} ≤ T${ceilings[j.key]}` : `${j.short} off`,
    )
    .join(" · ");
}

/** The right column's short form: "LP T2 · Hedge T1 · Rebalance T1 · LST T2". */
export function ceilingShort(pool: PoolOption, ceilings: Ceilings, switches: JobSwitches): string {
  return jobsFor(pool)
    .map((j) => `${j.side} ${jobOn(j, switches) ? `T${ceilings[j.key]}` : "off"}`)
    .join(" · ");
}

/** The programs the vault may call: Orca always, the SPL Stake Pool when idle SOL is staked. */
export function allowedPrograms(pool: PoolOption, switches: JobSwitches): string {
  return hasSol(pool) && switches.lst ? "Orca Whirlpool · SPL Stake Pool" : "Orca Whirlpool";
}

/** Number words for Nyx's line ("We do four jobs here"). */
export function countWord(n: number): string {
  return ["zero", "one", "two", "three", "four", "five"][n] ?? fmt(n, 0);
}
