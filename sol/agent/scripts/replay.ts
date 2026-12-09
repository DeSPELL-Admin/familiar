/**
 * Mainnet replay comparison (DES-985): hold, a fixed-range LP and Familiar's council on the mainnet Orca SOL/USDC
 * pool's last 30 days, at the 0.04% and 0.20% fee tiers. Nothing is sent to any chain.
 *
 *   pnpm -C sol/agent replay                         fetch 60 days (30 lookback + 30 replay), save, run
 *   pnpm -C sol/agent replay --data <snapshot.json>  rerun offline on a saved snapshot: the same numbers
 *
 * Options: --out <dir> (default ~/.familiar/sol-replay), --days <replay days, default 30>.
 * Writes snapshot.json (when fetched), report.md, report.json and chart.svg into the out folder and prints the report.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CoinGeckoClient } from "@familiar/sol-data";
import { chartSvg, markdownReport } from "../src/replay/report.ts";
import { runReplay } from "../src/replay/run.ts";
import { fetchSnapshot, type ReplaySnapshot, readSnapshot, writeSnapshot } from "../src/replay/snapshot.ts";
import { LOOKBACK_DAYS, ReplayWorld } from "../src/replay/world.ts";

const { values } = parseArgs({
  options: {
    data: { type: "string" },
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

let snapshot: ReplaySnapshot;
if (values.data) {
  snapshot = await readSnapshot(resolve(values.data));
  console.log(`Snapshot ${values.data} (fetched ${snapshot.fetchedAt})`);
} else {
  const client = new CoinGeckoClient();
  console.log(`Fetching ${LOOKBACK_DAYS + days} days of mainnet data (CoinGecko plan: ${client.config.plan})…`);
  snapshot = await fetchSnapshot(client, { days: LOOKBACK_DAYS + days });
  const path = join(out, "snapshot.json");
  await writeSnapshot(path, snapshot);
  console.log(`Saved ${path}: ${snapshot.candles.length} candles, ${snapshot.lstRatio.length} ratio points`);
}
console.log(`Candles: ${snapshot.sources.candles}`);
console.log(`JitoSOL: ${snapshot.sources.lstRatio}`);
console.log(`Active liquidity: ${snapshot.sources.activeLiquidity}`);

const started = Date.now();
const result = await runReplay(new ReplayWorld(snapshot), { days });
const report = markdownReport(result);
await writeFile(join(out, "report.md"), report);
await writeFile(join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
await writeFile(join(out, "chart.svg"), chartSvg(result));
console.log("");
console.log(report);
console.log(
  `Ran in ${((Date.now() - started) / 1000).toFixed(1)} s. Wrote report.md, report.json and chart.svg to ${out}`,
);
