/**
 * Sums up the bot's log: how many ticks and swaps, and how far the pool sat from the reference after each tick.
 *
 *   node sol/devnet/src/report.ts --cluster localnet [--pair jup] [--since 2026-12-08T10:00:00Z] [--pool <address>] [--log <path>]
 * Without --pool, the pair's pool in the cluster's record (when there is one). --pair: sol (default) or jup.
 */
import { readFileSync } from "node:fs";
import { parseClusterName, readFlags } from "./cluster.ts";
import { followLogPath, readDeployment, readJupDeployment } from "./deployment.ts";
import { FOLLOW_PCT } from "./drift.ts";
import { type FollowRecord, settledDriftPct } from "./follow.ts";
import { parsePairId } from "./pair.ts";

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

const maxAbs = (values: readonly number[]): number => values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

/** Parses a JSON-lines log, skipping blank lines and a line the bot is still writing. */
export function parseRecords(text: string): FollowRecord[] {
  const records: FollowRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as FollowRecord);
    } catch {
      // a half-written last line
    }
  }
  return records;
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
    maxSettledDriftPct: Number(maxAbs(settled).toFixed(4)),
    maxDriftBeforePct: Number(maxAbs(before).toFixed(4)),
    withinFollowPct: settled.length ? Number(((within / settled.length) * 100).toFixed(1)) : 0,
  };
}

function main(): void {
  const flags = readFlags(process.argv.slice(2));
  const cluster = parseClusterName(flags.get("cluster"));
  const pair = parsePairId(flags.get("pair"));
  const path = flags.get("log") ?? followLogPath(cluster, pair);
  const since = flags.has("since") ? Date.parse(flags.get("since") ?? "") : Number.NEGATIVE_INFINITY;
  const pool = flags.get("pool") ?? (pair === "sol" ? readDeployment(cluster) : readJupDeployment(cluster))?.pool;
  const records = parseRecords(readFileSync(path, "utf8")).filter(
    (record) => Date.parse(record.t) >= since && (!pool || record.pool === pool),
  );
  console.log(JSON.stringify(summarize(records), null, 2));
}

if (import.meta.main) main();
