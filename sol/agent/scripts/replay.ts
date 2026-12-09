/**
 * Mainnet replay comparison (DES-985, DES-989): hold, a fixed-range LP and Familiar's council (at the demo tiers and at
 * the top tier) on the mainnet Orca SOL/USDC pool, at the 0.04% fee tier (the headline) and 0.20% (an income upper
 * bound, appendix only). Nothing is sent to any chain.
 *
 *   pnpm -C sol/agent replay
 *       fetch 60 days of 15-minute candles (30 lookback + 30 replay), 180 days of hourly candles (the most the keyless
 *       API serves), 31 days of 1-minute and 180 days of 5-minute candles (for the LVR on finer candles) and the
 *       current perp funding; save them all, and run: the last 30 days on 15-minute candles, then every back-to-back
 *       30-day window the hourly data holds after its lookback. The fetch takes about 20 minutes (the keyless rate).
 *   pnpm -C sol/agent replay --data <snapshot.json> --hourly <snapshot-hourly.json> [--minute <fine-60.json>]
 *       [--five <fine-300.json>] [--funding <funding.json, or the sampler's derivatives-samples.jsonl>]...
 *       rerun offline on saved files: the same numbers (leave out --hourly to skip the windows, --minute and --five
 *       to skip the finer LVR; --funding can repeat, one sensitivity line each)
 *
 * Options: --out <dir> (default ~/.familiar/sol-replay), --days <replay days, default 30>.
 * Writes snapshot.json, snapshot-hourly.json, fine-60.json, fine-300.json and funding.json (when fetched), report.md,
 * report.json and chart.svg into the out folder and prints the report.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Candle, CoinGeckoClient, ORCA_SOL_USDC } from "@familiar/sol-data";
import { type FineCandles, type FineLvr, fetchFine, fineLvrOf, readFine, writeFine } from "../src/replay/fine.ts";
import { type FundingInput, fetchFunding, readFunding, writeFunding } from "../src/replay/funding.ts";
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
    minute: { type: "string" },
    five: { type: "string" },
    funding: { type: "string", multiple: true },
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
let minute: FineCandles | null = null;
let five: FineCandles | null = null;
const fundings: FundingInput[] = [];
if ((values.hourly || values.minute || values.five || values.funding?.length) && !values.data) {
  console.error(
    "--hourly, --minute, --five and --funding need --data: give the saved files, or none to fetch them all",
  );
  process.exit(2);
}
if (values.data) {
  snapshot = await readSnapshot(resolve(values.data));
  if (values.hourly) hourly = await readSnapshot(resolve(values.hourly));
  // The replay world is SOL/USDC's (its mints, reference and JitoSOL): another pool's data would be scored as SOL.
  for (const s of [snapshot, hourly]) {
    if (s && s.pool.address !== ORCA_SOL_USDC.address) {
      console.error(`${s.pool.address}: the replay runs on Orca SOL/USDC (${ORCA_SOL_USDC.address}) only`);
      process.exit(2);
    }
  }
  if (values.minute) minute = await readFine(resolve(values.minute));
  if (values.five) five = await readFine(resolve(values.five));
  if (minute && minute.barSec !== 60) throw new Error(`--minute: ${minute.barSec}-second candles, not 1-minute`);
  if (five && five.barSec !== 300) throw new Error(`--five: ${five.barSec}-second candles, not 5-minute`);
  for (const f of values.funding ?? []) fundings.push(await readFunding(resolve(f)));
} else {
  const client = new CoinGeckoClient();
  console.log(`Fetching mainnet data (CoinGecko plan: ${client.config.plan})…`);
  // A day more than the lookback and the replay: the first meeting waits for a full hour and the newest candle is cut.
  snapshot = await fetchSnapshot(client, { days: LOOKBACK_DAYS + days + 1 });
  await writeSnapshot(join(out, "snapshot.json"), snapshot);
  hourly = await fetchSnapshot(client, { days: HOURLY_DAYS, barSec: HOUR_BAR_SEC });
  await writeSnapshot(join(out, "snapshot-hourly.json"), hourly);
  // The finest keyless candles over the headline (1-minute) and the windows (5-minute), for the LVR check.
  // They and the funding are optional: a fetch that falls short leaves its section out, not the report.
  const optional = async <T>(what: string, get: () => Promise<T>, save: (x: T) => Promise<void>) => {
    try {
      const x = await get();
      await save(x);
      return x;
    } catch (error) {
      console.error(`Skipping ${what}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  minute = await optional(
    "the 1-minute candles",
    () => fetchFine(client, { barSec: 60, days: days + 1 }),
    (x) => writeFine(join(out, "fine-60.json"), x),
  );
  five = await optional(
    "the 5-minute candles",
    () => fetchFine(client, { barSec: 300, days: HOURLY_DAYS }),
    (x) => writeFine(join(out, "fine-300.json"), x),
  );
  const now = await optional(
    "the funding rate",
    () => fetchFunding(client),
    (x) => writeFunding(join(out, "funding.json"), x),
  );
  if (now) fundings.push(now);
  const saved = [
    "snapshot.json",
    "snapshot-hourly.json",
    ...(minute ? ["fine-60.json"] : []),
    ...(five ? ["fine-300.json"] : []),
    ...(now ? ["funding.json"] : []),
  ];
  console.log(`Saved ${saved.join(", ")} to ${out}`);
}
describe("Snapshot", snapshot);
if (hourly) describe("Hourly snapshot", hourly);
for (const f of [minute, five]) {
  if (f)
    console.log(`Finer candles: ${f.candles.length} of ${f.barSec / 60} minutes, fetched ${f.fetchedAt} (${f.source})`);
}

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
const fine: FineLvr[] = [];
const tryFine = (
  label: string,
  results: readonly ReplayResult[],
  f: FineCandles | null,
  replayCandles: readonly Candle[],
) => {
  if (!f || results.length === 0) return;
  try {
    fine.push(fineLvrOf(label, results, f, replayCandles));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.warn(`No ${f.barSec / 60}-minute LVR for ${label}: ${error.message}`);
  }
};
tryFine("Headline", [result], minute, snapshot.candles);
tryFine("Headline", [result], five, snapshot.candles);
tryFine(`${windows?.windows.length ?? 0} windows`, windows?.windows ?? [], five, hourly?.candles ?? []);
for (const f of fundings) console.log(`Funding: ${(f.fundingHourly * 100).toFixed(5)}%/h, ${f.label}`);
const report = markdownReport(result, windows, sameSpan, fine, fundings);
await writeFile(join(out, "report.md"), report);
await writeFile(
  join(out, "report.json"),
  `${JSON.stringify({ replay: result, windows, sameSpan, fine, fundings }, null, 2)}\n`,
);
await writeFile(join(out, "chart.svg"), chartSvg(result));
console.log("");
console.log(report);
console.log(
  `Ran in ${((Date.now() - started) / 1000).toFixed(1)} s. Wrote report.md, report.json and chart.svg to ${out}`,
);
