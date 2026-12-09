/**
 * Fetches and saves a pool's replay data without running the replay (DES-991): 15-minute candles over the lookback
 * and replay days (61) and hourly candles over the 180 days the keyless API serves, in the replay's snapshot format,
 * with how many candle slots have no candle (a thin pool's empty slots). Read only: nothing is sent to any chain.
 *
 *   pnpm -C sol/agent replay-data -- --pool jup-usdc [--out <dir>]   # default ~/.familiar/sol-replay/<pool id>
 *
 * The replay runs on these files: `pnpm -C sol/agent replay -- --data <dir>/snapshot.json --hourly
 * <dir>/snapshot-hourly.json` (it fetches them itself, with the finer candles and funding, given --pool).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CoinGeckoClient, SCORING_POOLS } from "@familiar/sol-data";
import {
  BAR_SEC,
  type CandleGaps,
  candleGaps,
  fetchSnapshot,
  HOUR_BAR_SEC,
  type ReplaySnapshot,
  writeSnapshot,
} from "../src/replay/snapshot.ts";
import { LOOKBACK_DAYS } from "../src/replay/world.ts";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { pool: { type: "string", default: "jup-usdc" }, out: { type: "string" } },
});
const id = values.pool;
if (id !== "sol-usdc" && id !== "jup-usdc") {
  console.error(`--pool must be one of ${Object.keys(SCORING_POOLS).join(", ")} (got ${id})`);
  process.exit(2);
}
const pool = SCORING_POOLS[id];
// Outside the repo, like the replay's own output: the files are megabytes of candles.
const out = resolve(values.out ?? join(homedir(), ".familiar", "sol-replay", id));
await mkdir(out, { recursive: true });

// A one-off fetch of about 20 calls: ride out a keyless 429 longer than a meeting would (up to 6 waits, 60 s at most).
const client = new CoinGeckoClient({ maxRetries: 6 });
console.log(`${pool.name} ${pool.address} · CoinGecko plan ${client.config.plan} · into ${out}`);

const runs: { file: string; days: number; barSec: number }[] = [
  // The replay's 30-day lookback, 30 days of replay and a day for the first meeting's hour: as scripts/replay.ts.
  { file: "snapshot.json", days: LOOKBACK_DAYS + 30 + 1, barSec: BAR_SEC },
  { file: "snapshot-hourly.json", days: 180, barSec: HOUR_BAR_SEC },
];
const summary: { file: string; snapshot: ReplaySnapshot; gaps: CandleGaps }[] = [];
for (const r of runs) {
  // A thin pool may have had no trade in the window's first slots: up to 8 late, counted below as gaps.
  const snapshot = await fetchSnapshot(client, { pool, days: r.days, barSec: r.barSec, lateStartBars: 8 });
  await writeSnapshot(join(out, r.file), snapshot);
  // The whole window CoinGecko was asked for, from its first slot to the last one closed at that time, so quiet
  // edges count too; taken from the request, not the end of the fetch, which retries may push past a slot boundary.
  const askedFrom = Date.parse(snapshot.requested?.from ?? "") / 1000;
  const askedTo = Date.parse(snapshot.requested?.to ?? "") / 1000;
  if (!(askedFrom > 0 && askedTo > askedFrom))
    throw new Error(`${r.file}: the snapshot does not say which window was asked`);
  const fromSec = Math.floor(askedFrom / r.barSec) * r.barSec;
  const toSec = Math.floor(askedTo / r.barSec) * r.barSec - r.barSec;
  const gaps = candleGaps(snapshot.candles, snapshot.barSec, { fromSec, toSec });
  summary.push({ file: r.file, snapshot, gaps });
  const c = snapshot.candles;
  console.log(
    `${r.file}: ${c.length} candles of ${snapshot.barSec / 60} min, ${new Date((c[0]?.t ?? 0) * 1000).toISOString()} .. ${new Date((c.at(-1)?.t ?? 0) * 1000).toISOString()}` +
      ` · empty slots ${gaps.missing} of ${gaps.slots} (${(gaps.missingShare * 100).toFixed(2)}%)` +
      ` · longest ${gaps.longestGap.candles}${gaps.longestGap.from ? ` from ${gaps.longestGap.from}` : ""}`,
  );
  console.log(`  ${snapshot.sources.candles}`);
  console.log(`  ${snapshot.sources.activeLiquidity}, active liquidity ${snapshot.activeLiquidity.toFixed(0)}`);
}
await writeFile(
  join(out, "gaps.json"),
  `${JSON.stringify(
    {
      pool: { id, address: pool.address, name: pool.name },
      files: summary.map((s) => ({ file: s.file, barSec: s.snapshot.barSec, ...s.gaps })),
    },
    null,
    2,
  )}\n`,
);
console.log(`requests ${client.stats.requests}. Data provided by CoinGecko.`);
