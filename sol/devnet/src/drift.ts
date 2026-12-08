/**
 * How far our pool is from the CoinGecko reference, for the council (sol/agent): Nyx blocks moves made alone while
 * the gap is over `guardPct` (scene 2e, sol-vault.html?scene=drift), because it is our test pool lagging, not the
 * market. Reads the pool live from the chain; the reference is the caller's, or the bot's latest, or a fresh fetch.
 *
 *   node sol/devnet/src/drift.ts --cluster localnet        # prints one reading as JSON
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { connect } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { followLogPath, type PoolDeployment, requireDeployment } from "./deployment.ts";
import type { FollowRecord } from "./follow.ts";
import { readPoolState } from "./orca.ts";
import { driftPct, type FollowPoolState, sqrtPriceX64ToPrice } from "./pool-math.ts";
import { coinGeckoOptionsFromEnv, fetchSolUsd, type ReferencePrice } from "./reference.ts";

/** The bot keeps the pool within this of the reference. */
export const FOLLOW_PCT = 0.5;
/** Over this, Nyx blocks moves made alone (the design's 2% guard). */
export const GUARD_PCT = 2;
/** A bot that has not ticked for this long is late (it ticks every 10 s by default). */
export const BOT_LATE_SEC = 60;
/** A CoinGecko price older than this is stale (the design's "CoinGecko stale" chip: 2 min). */
export const REFERENCE_STALE_SEC = 120;

export type DriftStatus = "in-sync" | "drifting" | "blocked" | "stale-reference";

export interface DriftReading {
  pool: string;
  readAt: string;
  /** USDC per SOL in our pool now. */
  poolPrice: number;
  /** USD per SOL from CoinGecko. */
  referencePrice: number;
  referenceSource: "coingecko";
  referenceUpdatedAt: string;
  referenceAgeSec: number;
  /** Signed gap, percent: + = our pool above the reference. */
  driftPct: number;
  absDriftPct: number;
  followPct: number;
  guardPct: number;
  /**
   * in-sync: within followPct · drifting: over followPct, the bot should pull it back ·
   * blocked: over guardPct, moves made alone must wait · stale-reference: the reference is too old to compare.
   */
  status: DriftStatus;
  bot: {
    lastTickAt: string;
    ageSec: number;
    late: boolean;
    lastAction: FollowRecord["action"];
    lastSwapAt: string | null;
    lastSwapSignature: string | null;
  } | null;
}

export function driftStatus(absDrift: number, referenceAgeSec: number): DriftStatus {
  if (referenceAgeSec > REFERENCE_STALE_SEC) return "stale-reference";
  if (absDrift > GUARD_PCT) return "blocked";
  if (absDrift > FOLLOW_PCT) return "drifting";
  return "in-sync";
}

/** The last records of a JSON-lines log, newest last, read from its tail only. */
export function readLastRecords(path: string, maxBytes = 64 * 1024): FollowRecord[] {
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const lines = buffer.toString("utf8").split("\n");
  if (length < size) lines.shift(); // the first line may be cut
  const records: FollowRecord[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as FollowRecord);
    } catch {
      // a line being written right now
    }
  }
  return records;
}

export interface DriftInputs {
  pool: string;
  poolState: FollowPoolState;
  reference: ReferencePrice;
  botRecords: readonly FollowRecord[];
  now: number;
}

/** The reading from inputs already in hand (pure). */
export function computeDrift(inputs: DriftInputs): DriftReading {
  const { pool, poolState, reference, botRecords, now } = inputs;
  const poolPrice = sqrtPriceX64ToPrice(poolState.sqrtPriceX64, poolState.decimalsA, poolState.decimalsB);
  const signed = driftPct(poolPrice, reference.price);
  const referenceAgeSec = Math.max(0, (now - reference.updatedAtMs) / 1000);
  const last = botRecords.at(-1);
  const lastSwap = botRecords.findLast((record) => record.action === "swap");
  const botAge = last ? (now - Date.parse(last.t)) / 1000 : 0;
  return {
    pool,
    readAt: new Date(now).toISOString(),
    poolPrice: Number(poolPrice.toFixed(6)),
    referencePrice: reference.price,
    referenceSource: "coingecko",
    referenceUpdatedAt: new Date(reference.updatedAtMs).toISOString(),
    referenceAgeSec: Number(referenceAgeSec.toFixed(1)),
    driftPct: Number(signed.toFixed(4)),
    absDriftPct: Number(Math.abs(signed).toFixed(4)),
    followPct: FOLLOW_PCT,
    guardPct: GUARD_PCT,
    status: driftStatus(Math.abs(signed), referenceAgeSec),
    bot: last
      ? {
          lastTickAt: last.t,
          ageSec: Number(botAge.toFixed(1)),
          late: botAge > BOT_LATE_SEC,
          lastAction: last.action,
          lastSwapAt: lastSwap?.t ?? null,
          lastSwapSignature: lastSwap?.swap?.signature ?? null,
        }
      : null,
  };
}

/** The bot's latest reference, if it is younger than the stale limit. */
function referenceFromBot(records: readonly FollowRecord[], now: number): ReferencePrice | null {
  const last = records.findLast((record) => record.referencePrice !== null && record.referenceUpdatedAt !== null);
  if (!last?.referencePrice || !last.referenceUpdatedAt) return null;
  const updatedAtMs = Date.parse(last.referenceUpdatedAt);
  if (now - updatedAtMs > REFERENCE_STALE_SEC * 1000) return null;
  return { price: last.referencePrice, updatedAtMs, fetchedAtMs: Date.parse(last.t), source: "coingecko" };
}

export interface ReadDriftOptions {
  deployment: PoolDeployment;
  /** The caller's own CoinGecko SOL/USD (e.g. sol/data's), so no extra request is made. */
  reference?: ReferencePrice;
  /** Defaults to the bot's log for the deployment's cluster. */
  logPath?: string;
  /** Defaults to the public cluster settings. */
  readPool?: () => Promise<FollowPoolState>;
  fetchReference?: () => Promise<ReferencePrice>;
  now?: () => number;
}

/** One live reading: what sol/agent calls before a council acts alone. */
export async function readDrift(options: ReadDriftOptions): Promise<DriftReading> {
  const { deployment } = options;
  const now = options.now ?? Date.now;
  const records = readLastRecords(options.logPath ?? followLogPath(deployment.cluster));
  const readPool = options.readPool ?? (() => readPoolState(connect(resolveCluster(deployment.cluster)), deployment));
  const poolState = await readPool();
  const reference =
    options.reference ??
    referenceFromBot(records, now()) ??
    (await (options.fetchReference ?? (() => fetchSolUsd(coinGeckoOptionsFromEnv())))());
  return computeDrift({ pool: deployment.pool, poolState, reference, botRecords: records, now: now() });
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = parseClusterName(flags.get("cluster"));
  console.log(JSON.stringify(await readDrift({ deployment: requireDeployment(cluster) }), null, 2));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[drift] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
