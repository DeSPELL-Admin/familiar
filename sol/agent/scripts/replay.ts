/**
 * Mainnet replay comparison (DES-985): hold, a fixed-range LP and Familiar's council on the mainnet Orca SOL/USDC
 * pool, at the 0.04% fee tier (the headline) and 0.20% (an income upper bound, appendix only). Nothing is sent to any
 * chain.
 *
 *   pnpm -C sol/agent replay
 *       fetch 60 days of 15-minute candles (30 lookback + 30 replay) and 180 days of hourly candles (the most the
 *       keyless API serves), save both, and run: the last 30 days on 15-minute candles, then every back-to-back
 *       30-day window the hourly data holds after its lookback
 *   pnpm -C sol/agent replay --data <snapshot.json> --hourly <snapshot-hourly.json>
 *       rerun offline on saved snapshots: the same numbers (leave out --hourly to skip the windows)
 *
 * Options: --out <dir> (default ~/.familiar/sol-replay), --days <replay days, default 30>.
 * Writes snapshot.json and snapshot-hourly.json (when fetched), report.md, report.json and chart.svg into the out
 * folder and prints the report.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CoinGeckoClient } from "@familiar/sol-data";
import { chartSvg, markdownReport } from "../src/replay/report.ts";
import { FEE_TIERS, type ReplayResult, runReplay, runWindows, type WindowsResult } from "../src/replay/run.ts";
import {
  fetchSnapshot,
  HOUR_BAR_SEC,
  type ReplaySnapshot,
  readSnapshot,
  writeSnapshot,
} from "../src/replay/snapshot.ts";
import { LOOKBACK_DAYS, ReplayWorld } from "../src/replay/world.ts";

/** The keyless OHLCV history: GeckoTerminal serves 180 days. */
const HOURLY_DAYS = 180;

const { values } = parseArgs({
  options: {
    data: { type: "string" },
    hourly: { type: "string" },
    out: { type: "string" },
    days: { type: "string" },
  },
});
const days = values.days === undefined ? 30 : Number(values.days);
if (!(days > 0)) {
  console.error("--days must be a positive number");
  process.exit(2);
}
const out = resolve(values.out ?? join(homedir(), ".familiar", "sol-replay"));
await mkdir(out, { recursive: true });

const describe = (name: string, s: ReplaySnapshot) => {
  console.log(`${name}: ${s.candles.length} candles of ${s.barSec / 60} minutes, fetched ${s.fetchedAt}`);
  console.log(`  Candles: ${s.sources.candles}`);
  console.log(`  JitoSOL: ${s.sources.lstRatio}`);
  console.log(`  Active liquidity: ${s.sources.activeLiquidity}`);
};

let snapshot: ReplaySnapshot;
let hourly: ReplaySnapshot | null = null;
if (values.hourly && !values.data) {
  console.error("--hourly needs --data: give both saved snapshots, or neither to fetch both");
  process.exit(2);
}
if (values.data) {
  snapshot = await readSnapshot(resolve(values.data));
  if (values.hourly) hourly = await readSnapshot(resolve(values.hourly));
} else {
  const client = new CoinGeckoClient();
  console.log(`Fetching mainnet data (CoinGecko plan: ${client.config.plan})…`);
  // A day more than the lookback and the replay: the first meeting waits for a full hour and the newest candle is cut.
  snapshot = await fetchSnapshot(client, { days: LOOKBACK_DAYS + days + 1 });
  await writeSnapshot(join(out, "snapshot.json"), snapshot);
  hourly = await fetchSnapshot(client, { days: HOURLY_DAYS, barSec: HOUR_BAR_SEC });
  await writeSnapshot(join(out, "snapshot-hourly.json"), hourly);
  console.log(`Saved snapshot.json and snapshot-hourly.json to ${out}`);
}
describe("Snapshot", snapshot);
if (hourly) describe("Hourly snapshot", hourly);

const started = Date.now();
const result = await runReplay(new ReplayWorld(snapshot), { days });
let windows: WindowsResult | null = null;
let sameSpan: ReplayResult | null = null;
if (hourly) {
  const world = new ReplayWorld(hourly);
  try {
    windows = await runWindows(world, { windowDays: 30 });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.warn(`No windows: ${error.message}`);
  }
  // The headline's own days on hourly candles, when the hourly data holds them with their lookback.
  const startSec = Date.parse(result.from) / 1000;
  if (startSec >= world.firstMeetingSec && Date.parse(result.to) / 1000 <= world.endSec) {
    sameSpan = await runReplay(world, { startSec, days: result.days, tiers: FEE_TIERS.slice(0, 1) });
  }
}
const report = markdownReport(result, windows, sameSpan);
await writeFile(join(out, "report.md"), report);
await writeFile(join(out, "report.json"), `${JSON.stringify({ replay: result, windows, sameSpan }, null, 2)}\n`);
await writeFile(join(out, "chart.svg"), chartSvg(result));
console.log("");
console.log(report);
console.log(
  `Ran in ${((Date.now() - started) / 1000).toFixed(1)} s. Wrote report.md, report.json and chart.svg to ${out}`,
);
