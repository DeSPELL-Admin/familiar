import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PoolDeployment } from "./deployment.ts";
import { computeDrift, driftStatus, readDrift, readLastRecords } from "./drift.ts";
import type { FollowRecord } from "./follow.ts";
import { priceToSqrtPriceX64 } from "./pool-math.ts";

const now = Date.parse("2026-12-08T14:00:00Z");
const poolAt = (price: number) => ({
  sqrtPriceX64: priceToSqrtPriceX64(price, 9, 6),
  liquidity: 10n ** 12n,
  feeRate: 2000,
  decimalsA: 9,
  decimalsB: 6,
});
const reference = (price: number, ageSec = 12) => ({
  price,
  updatedAtMs: now - ageSec * 1000,
  fetchedAtMs: now,
  source: "coingecko" as const,
});
const record = (t: string, action: FollowRecord["action"], extra: Partial<FollowRecord> = {}): FollowRecord => ({
  t,
  pool: "Pool111",
  referencePrice: 142.4,
  referenceUpdatedAt: "2026-12-08T13:59:50.000Z",
  referenceAgeSec: 5,
  poolPriceBefore: 142.4,
  driftBeforePct: 0,
  action,
  ...extra,
});

test("status bands: in sync, drifting, blocked over the 2% guard, stale reference", () => {
  assert.equal(driftStatus(0.4, 10), "in-sync");
  assert.equal(driftStatus(0.6, 10), "drifting");
  assert.equal(driftStatus(2.6, 10), "blocked");
  assert.equal(driftStatus(0.1, 180), "stale-reference");
});

test("scene 2e: pool 146.10 vs CoinGecko 142.40 reads as 2.6% and blocked", () => {
  const reading = computeDrift({
    pool: "Pool111",
    poolState: poolAt(146.1),
    reference: reference(142.4),
    botRecords: [
      record("2026-12-08T13:59:20.000Z", "swap", {
        swap: { input: "USDC", amount: 5, capped: false, signature: "sigA" },
      }),
      record("2026-12-08T13:59:30.000Z", "hold"),
    ],
    now,
  });
  assert.equal(reading.driftPct, 2.5983);
  assert.equal(reading.status, "blocked");
  assert.equal(reading.referenceAgeSec, 12);
  assert.deepEqual(reading.bot, {
    lastTickAt: "2026-12-08T13:59:30.000Z",
    ageSec: 30,
    late: false,
    lastAction: "hold",
    lastSwapAt: "2026-12-08T13:59:20.000Z",
    lastSwapSignature: "sigA",
  });
});

test("a bot that stopped ticking is late; no bot log reads as null", () => {
  const late = computeDrift({
    pool: "P",
    poolState: poolAt(142.4),
    reference: reference(142.4),
    botRecords: [record("2026-12-08T13:55:00.000Z", "hold")],
    now,
  });
  assert.equal(late.bot?.late, true);
  const none = computeDrift({ pool: "P", poolState: poolAt(142.4), reference: reference(142.4), botRecords: [], now });
  assert.equal(none.bot, null);
  assert.equal(none.status, "in-sync");
});

test("reads the last records from the log tail, skipping a cut first line and a half-written last one", () => {
  const dir = mkdtempSync(join(tmpdir(), "drift-"));
  const path = join(dir, "follow.log");
  const lines = Array.from({ length: 50 }, (_, i) =>
    JSON.stringify(record(new Date(now - (50 - i) * 10_000).toISOString(), "hold")),
  );
  writeFileSync(path, `${lines.join("\n")}\n{"t":"half`);
  const records = readLastRecords(path, 1000);
  assert.ok(records.length > 0 && records.length < 50);
  assert.equal(records.at(-1)?.t, new Date(now - 10_000).toISOString());
  assert.deepEqual(readLastRecords(join(dir, "missing.log")), []);
});

test("readDrift uses the bot's fresh reference before fetching one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "drift-"));
  const logPath = join(dir, "follow.log");
  writeFileSync(logPath, `${JSON.stringify(record("2026-12-08T13:59:55.000Z", "hold"))}\n`);
  const deployment = { cluster: "localnet", pool: "Pool111" } as PoolDeployment;
  let fetched = 0;
  const fetchReference = async () => {
    fetched++;
    return reference(150);
  };
  const fromBot = await readDrift({
    deployment,
    logPath,
    readPool: async () => poolAt(142.4),
    fetchReference,
    now: () => now,
  });
  assert.equal(fromBot.referencePrice, 142.4);
  assert.equal(fetched, 0);

  const later = () => now + 10 * 60_000; // the bot's reference is now too old
  const fetchedReading = await readDrift({
    deployment,
    logPath,
    readPool: async () => poolAt(142.4),
    fetchReference,
    now: later,
  });
  assert.equal(fetchedReading.referencePrice, 150);
  assert.equal(fetched, 1);
});
