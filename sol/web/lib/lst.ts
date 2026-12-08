import type { Stamp } from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import { pct } from "./format.ts";

/**
 * What the LST job weighs: JitoSOL's staking yield (CoinGecko 30-day JitoSOL/SOL ratio, a log fit: sol/data
 * getLstRatio), the cost of unstaking, and how many idle days pay that cost back (lst_economics).
 */
export interface LstFigures {
  /** Yearly yield (fraction: 0.037 = 3.7%). */
  apy: number;
  /** Cost of leaving JitoSOL (fraction). */
  exitFee: number;
  /** Idle days after which staking has paid for the exit. */
  breakEvenDays: number;
  stamp: Stamp;
}

/** The design's numbers, stamped demo until the agent API serves the live ones. */
export const LST_DEMO: LstFigures = { apy: 0.072, exitFee: 0.001, breakEvenDays: 5, stamp: DEMO_STAMP };

/** "JitoSOL 7.2% a year · CoinGecko 30-day ratio · exit 0.1% · pays off after 5 days idle" */
export function lstLine(f: LstFigures): string {
  const days = Math.round(f.breakEvenDays);
  return `JitoSOL ${pct(f.apy, 1)} a year · CoinGecko 30-day ratio · exit ${pct(f.exitFee, 1)} · pays off after ${days} day${days === 1 ? "" : "s"} idle`;
}
