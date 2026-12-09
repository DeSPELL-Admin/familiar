/**
 * Fetches and saves a pool's replay data without running the replay (DES-991): 15-minute candles over the lookback
 * and replay days (61) and hourly candles over the 180 days the keyless API serves, in the replay's snapshot format,
 * with how many candle slots have no candle (a thin pool's empty slots). Read only: nothing is sent to any chain.
 *
 *   pnpm -C sol/agent replay-data -- --pool jup-usdc [--out <dir>]
 *
 * The replay itself runs SOL/USDC only (its world prices SOL and JitoSOL); these files are the JUP/USDC data for it.
 */
import { mkdir, writeFile } from "node:fs/promises";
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
const out = resolve(values.out ?? join("replay-data", id));
await mkdir(out, { recursive: true });

const client = new CoinGeckoClient();
console.log(`${pool.name} ${pool.address} · CoinGecko plan ${client.config.plan} · into ${out}`);

const runs: { file: string; days: number; barSec: number }[] = [
  // The replay's 30-day lookback, 30 days of replay and a day for the first meeting's hour: as scripts/replay.ts.
  { file: "snapshot.json", days: LOOKBACK_DAYS + 30 + 1, barSec: BAR_SEC },
  { file: "snapshot-hourly.json", days: 180, barSec: HOUR_BAR_SEC },
];
const summary: { file: string; snapshot: ReplaySnapshot; gaps: CandleGaps }[] = [];
for (const r of runs) {
  const snapshot = await fetchSnapshot(client, { pool, days: r.days, barSec: r.barSec });
  await writeSnapshot(join(out, r.file), snapshot);
  const gaps = candleGaps(snapshot.candles, snapshot.barSec);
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
