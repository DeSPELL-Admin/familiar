/**
 * Sums up the bot's log: how many ticks and swaps, and how far the pool sat from the reference after each tick.
 *
 *   node sol/devnet/src/report.ts --cluster localnet [--since 2026-12-08T10:00:00Z] [--log <path>]
 */
import { readFileSync } from "node:fs";
import { parseClusterName, readFlags } from "./cluster.ts";
import { followLogPath } from "./deployment.ts";
import { FOLLOW_PCT } from "./drift.ts";
import { type FollowRecord, settledDriftPct } from "./follow.ts";

export interface FollowReport {
  from: string;
  to: string;
  ticks: number;
  swaps: number;
  errors: number;
  staleReference: number;
  /** Largest |gap| the pool was left at after a tick (after the swap, if any), percent. */
  maxSettledDriftPct: number;
  /** Largest |gap| seen before the bot acted, percent. */
  maxDriftBeforePct: number;
  /** Ticks left within FOLLOW_PCT, percent of ticks with a reference. */
  withinFollowPct: number;
}

export function summarize(records: readonly FollowRecord[]): FollowReport | null {
  const first = records[0];
  const last = records.at(-1);
  if (!first || !last) return null;
  const settled = records.map(settledDriftPct).filter((value): value is number => value !== null);
  const before = records.map((r) => r.driftBeforePct).filter((value): value is number => value !== null);
  const within = settled.filter((value) => Math.abs(value) <= FOLLOW_PCT).length;
  return {
    from: first.t,
    to: last.t,
    ticks: records.length,
    swaps: records.filter((r) => r.action === "swap").length,
    errors: records.filter((r) => r.action === "error").length,
    staleReference: records.filter((r) => r.action === "stale-reference").length,
    maxSettledDriftPct: Number(Math.max(0, ...settled.map(Math.abs)).toFixed(4)),
    maxDriftBeforePct: Number(Math.max(0, ...before.map(Math.abs)).toFixed(4)),
    withinFollowPct: settled.length ? Number(((within / settled.length) * 100).toFixed(1)) : 0,
  };
}

function main(): void {
  const flags = readFlags(process.argv.slice(2));
  const path = flags.get("log") ?? followLogPath(parseClusterName(flags.get("cluster")));
  const since = flags.has("since") ? Date.parse(flags.get("since") ?? "") : Number.NEGATIVE_INFINITY;
  const records = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as FollowRecord)
    .filter((record) => Date.parse(record.t) >= since);
  console.log(JSON.stringify(summarize(records), null, 2));
}

if (import.meta.main) main();
