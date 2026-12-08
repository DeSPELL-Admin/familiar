/**
 * Collects CoinGecko derivatives samples on its own (DES-970), so the open interest change over an hour and the
 * funding average have history behind them. CoinGecko keeps none: only what we sample exists.
 *
 *   pnpm -C sol/data sample                      # every 5 minutes, forever, into the default file
 *   pnpm -C sol/data sample -- --every 10 --file /path/to/samples.jsonl
 *   pnpm -C sol/data sample -- --once            # one sample and exit
 *
 * Keyless by default: one /derivatives call per sample (288 a day at 5 minutes), far inside the public limit. The
 * file is one JSON line per sample, kept for 8 days; copy it to the agent's machine to carry the history over.
 * Read only: nothing is sent to any chain.
 */
import { CoinGeckoClient } from "../src/client.ts";
import { getDerivatives } from "../src/derivatives.ts";
import {
  FileSampleStore,
  fundingAverage,
  historyHours,
  KEEP_HOURS,
  MATCH_TOLERANCE_MIN,
  openInterestChange,
  sampleFrom,
} from "../src/signals/history.ts";
import { DEFAULT_SAMPLES_FILE } from "./sample-derivatives-file.ts";

const args = process.argv.slice(2).filter((a) => a !== "--");
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  // A forgotten value must not fall back to the default file: that could be another sampler's.
  if (value === undefined || value.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return value;
}
const once = args.includes("--once");
const every = Number(flag("--every") ?? 5);
// The hour-ago sample must sit within MATCH_TOLERANCE_MIN of the hour mark, so samples must be at most twice that apart.
if (!Number.isFinite(every) || every < 1 || every > 2 * MATCH_TOLERANCE_MIN) {
  console.error(`--every must be 1 to ${2 * MATCH_TOLERANCE_MIN} minutes (got ${flag("--every")})`);
  process.exit(2);
}
const file = flag("--file") ?? process.env.SOL_SIGNALS_SAMPLES ?? DEFAULT_SAMPLES_FILE;
const store = new FileSampleStore(file);
const client = new CoinGeckoClient();

const pct = (r: number, dp = 1) => `${r >= 0 ? "+" : "−"}${(Math.abs(r) * 100).toFixed(dp)}%`;

async function sampleOnce(): Promise<void> {
  const d = await getDerivatives(client);
  await store.append(sampleFrom(d.fetchedAt, d.data));
  const all = await store.load();
  const oi = openInterestChange(all);
  const avg = fundingAverage(all);
  const funding = d.data.fundingHourly;
  console.log(
    [
      d.fetchedAt,
      `${d.data.tickers.length} markets`,
      `OI $${(d.data.openInterestUsd / 1e6).toFixed(1)}M`,
      `funding ${funding === null ? "—" : `${pct(funding, 4)}/h`}`,
      `OI 1h ${oi === null ? "— (needs a sample from an hour ago)" : pct(oi.change)}`,
      `funding avg ${avg === null ? "— (needs 24 h)" : `${pct(avg.hourly, 4)}/h over ${Math.round(avg.windowHours)} h`}`,
      `history ${historyHours(all).toFixed(1)} h · ${all.length} samples`,
    ].join(" · "),
  );
}

let lastPrune = 0;
async function tick(): Promise<void> {
  try {
    await sampleOnce();
    if (Date.now() - lastPrune > 3_600_000) {
      await store.prune(new Date(Date.now() - KEEP_HOURS * 3_600_000).toISOString());
      lastPrune = Date.now();
    }
  } catch (err) {
    // One failed sample leaves a gap; the next one carries on.
    console.error(`${new Date().toISOString()} sample failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log(`Sampling CoinGecko derivatives (SOL perps) ${once ? "once" : `every ${every} min`} into ${file}`);
await tick();
if (!once) {
  // The next tick is scheduled when this one ends, so two never overlap (prune rewrites the file).
  let timer: NodeJS.Timeout | undefined;
  const next = () => {
    timer = setTimeout(() => void tick().then(next), every * 60_000);
  };
  next();
  const stop = () => {
    clearTimeout(timer);
    console.log("stopped");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
