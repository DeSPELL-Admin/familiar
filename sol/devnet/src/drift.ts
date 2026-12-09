/**
 * How far our pool is from the CoinGecko reference, for the council (sol/agent): Nyx blocks moves made alone while
 * the gap is over `guardPct` (scene 2e, sol-vault.html?scene=drift), because it is our test pool lagging, not the
 * market. Reads the pool live from the chain; the reference is the caller's, or the bot's latest, or a fresh fetch.
 *
 *   node sol/devnet/src/drift.ts --cluster localnet [--pair jup]   # prints one reading as JSON
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { connect } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { followLogPath } from "./deployment.ts";
import type { FollowRecord } from "./follow.ts";
import { readPoolState } from "./orca.ts";
import { type PoolDeployment, type PoolPair, parsePairId, requirePair, solPair } from "./pair.ts";
import { driftPct, type FollowPoolState, sqrtPriceX64ToPrice } from "./pool-math.ts";
import { coinGeckoOptionsFromEnv, fetchUsdPrice, type ReferencePrice } from "./reference.ts";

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
  /** USDC per token A (SOL, JUP) in our pool now. */
  poolPrice: number;
  /** USD per token A from CoinGecko. */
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
   * blocked: over guardPct, whatever the reference's age · stale-reference: within guardPct but the reference is
   * too old to trust the gap · drifting: over followPct, the bot should pull it back · in-sync: within followPct.
   */
  status: DriftStatus;
  /** True when moves made alone must wait: the pool is off by more than guardPct, or the reference is stale. */
  guardBlocks: boolean;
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
  if (absDrift > GUARD_PCT) return "blocked";
  if (referenceAgeSec > REFERENCE_STALE_SEC) return "stale-reference";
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
  const status = driftStatus(Math.abs(signed), referenceAgeSec);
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
    status,
    guardBlocks: status === "blocked" || status === "stale-reference",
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

/** The bot's latest reference, whatever its age (the reading's referenceAgeSec shows it). */
function referenceFromBot(records: readonly FollowRecord[]): ReferencePrice | null {
  const last = records.findLast((record) => record.referencePrice !== null && record.referenceUpdatedAt !== null);
  if (!last?.referencePrice || !last.referenceUpdatedAt) return null;
  return {
    price: last.referencePrice,
    updatedAtMs: Date.parse(last.referenceUpdatedAt),
    fetchedAtMs: Date.parse(last.t),
    source: "coingecko",
  };
}

export interface ReadDriftOptions {
  /** The SOL pool's record (as before), or either pool as a `PoolPair` (pair.ts). */
  deployment: PoolDeployment | PoolPair;
  /** The caller's own CoinGecko price of token A (e.g. sol/data's), so no extra request is made. */
  reference?: ReferencePrice;
  /** Defaults to the bot's log for the deployment's cluster. */
  logPath?: string;
  /** Defaults to the public cluster settings. */
  readPool?: () => Promise<FollowPoolState>;
  fetchReference?: () => Promise<ReferencePrice>;
  now?: () => number;
}

/**
 * One live reading: what sol/agent calls before a council acts alone.
 * The reference is the caller's, else the bot's if fresh, else a CoinGecko fetch; if that fetch fails, the bot's
 * older one (the reading then says stale-reference). Throws only when the pool cannot be read or no reference
 * exists at all; callers should treat a throw as guardBlocks.
 */
export async function readDrift(options: ReadDriftOptions): Promise<DriftReading> {
  const pair = "id" in options.deployment ? options.deployment : solPair(options.deployment);
  const now = options.now ?? Date.now;
  // Only this pool's records: a log can outlive a pool (setup --force) while an old bot still ticks on it.
  const records = readLastRecords(options.logPath ?? followLogPath(pair.cluster, pair.id)).filter(
    (record) => record.pool === pair.pool,
  );
  const readPool = options.readPool ?? (() => readPoolState(connect(resolveCluster(pair.cluster)), pair));
  const poolState = await readPool();
  const fetchReference =
    options.fetchReference ?? (() => fetchUsdPrice(pair.coinId, pair.symbolA, coinGeckoOptionsFromEnv()));
  const reference = options.reference ?? (await pickReference(records, now(), fetchReference));
  return computeDrift({ pool: pair.pool, poolState, reference, botRecords: records, now: now() });
}

async function pickReference(
  records: readonly FollowRecord[],
  now: number,
  fetchReference: () => Promise<ReferencePrice>,
): Promise<ReferencePrice> {
  const fromBot = referenceFromBot(records);
  if (fromBot && now - fromBot.updatedAtMs <= REFERENCE_STALE_SEC * 1000) return fromBot;
  try {
    return await fetchReference();
  } catch (error) {
    if (fromBot) return fromBot;
    throw error;
  }
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = parseClusterName(flags.get("cluster"));
  const pair = requirePair(cluster, parsePairId(flags.get("pair")));
  console.log(JSON.stringify(await readDrift({ deployment: pair }), null, 2));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[drift] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
