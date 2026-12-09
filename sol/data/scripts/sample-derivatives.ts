/**
 * Collects CoinGecko derivatives samples on its own (DES-970), so the open interest change over an hour and the
 * funding average have history behind them. CoinGecko keeps none: only what we sample exists.
 *
 *   pnpm -C sol/data sample                      # SOL and JUP every 5 minutes, forever, into the default files
 *   pnpm -C sol/data sample -- --coin sol        # SOL only (also: jup, or CoinGecko ids, comma separated)
 *   pnpm -C sol/data sample -- --every 10 --file /path/to/samples.jsonl
 *   pnpm -C sol/data sample -- --once            # one sample and exit
 *
 * One /derivatives call per sample for every coin together (288 a day at 5 minutes), far inside the keyless limit.
 * Each coin has its own file (DES-991), so one coin's open interest never reads as another's jump: SOL's is `--file`
 * (default ~/.familiar/sol-data/derivatives-samples.jsonl, as before), another coin's sits beside it with the coin id
 * added (`samplesFileFor`). One JSON line per sample, kept for 8 days. Read only: nothing is sent to any chain.
 */
import { CoinGeckoClient } from "../src/client.ts";
import { getDerivatives, type PerpSummary, summaryForCoin } from "../src/derivatives.ts";
import { COIN_IDS } from "../src/pools.ts";
import { DEFAULT_SAMPLES_FILE, samplesFileFor } from "../src/signals/files.ts";
import {
  FileSampleStore,
  fundingAverage,
  historyHours,
  KEEP_HOURS,
  MATCH_TOLERANCE_MIN,
  openInterestChange,
  sampleFrom,
} from "../src/signals/history.ts";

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
const solFile = flag("--file") ?? process.env.SOL_SIGNALS_SAMPLES ?? DEFAULT_SAMPLES_FILE;
const ALIASES: Record<string, string> = COIN_IDS;
let coins: string[];
try {
  coins = [...new Set((flag("--coin") ?? "sol,jup").split(",").map((c) => ALIASES[c.trim()] ?? c.trim()))].filter(
    (c) => c !== "",
  );
  if (coins.length === 0) throw new RangeError("--coin needs at least one coin");
  // Throws on anything that is not a CoinGecko id, before it becomes part of a path.
  for (const c of coins) samplesFileFor(c, solFile);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
const stores = new Map(coins.map((c) => [c, new FileSampleStore(samplesFileFor(c, solFile))]));
const client = new CoinGeckoClient();

const pct = (r: number, dp = 1) => `${r >= 0 ? "+" : "−"}${(Math.abs(r) * 100).toFixed(dp)}%`;

async function sampleOnce(): Promise<void> {
  const all = await getDerivatives(client, { coinIds: coins });
  for (const [coin, store] of stores) {
    // Each coin's markets only, summed on their own: the same weighting getDerivatives uses for one coin.
    const own = summaryForCoin(all.data, coin);
    // No market for this coin in the answer: a gap, not a sample with no open interest (that would read as a drop).
    if (own.tickers.length === 0) {
      console.error(`${all.fetchedAt} ${coin}: no perp market in the answer, sample skipped`);
      continue;
    }
    // One coin's file failing must not cost the other coins their sample.
    try {
      await store.append(sampleFrom(all.fetchedAt, own));
      await report(coin, all.fetchedAt, own, await store.load());
    } catch (err) {
      console.error(`${all.fetchedAt} ${coin}: sample not saved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function report(
  coin: string,
  at: string,
  d: PerpSummary,
  history: Awaited<ReturnType<FileSampleStore["load"]>>,
): Promise<void> {
  const oi = openInterestChange(history);
  const avg = fundingAverage(history);
  const funding = d.fundingHourly;
  console.log(
    [
      at,
      coin,
      `${d.tickers.length} markets`,
      `OI $${(d.openInterestUsd / 1e6).toFixed(1)}M`,
      `funding ${funding === null ? "—" : `${pct(funding, 4)}/h`}`,
      `OI 1h ${oi === null ? "— (needs a sample from an hour ago)" : pct(oi.change)}`,
      `funding avg ${avg === null ? "— (needs 24 h)" : `${pct(avg.hourly, 4)}/h over ${Math.round(avg.windowHours)} h`}`,
      `history ${historyHours(history).toFixed(1)} h · ${history.length} samples`,
    ].join(" · "),
  );
}

let lastPrune = 0;
async function tick(): Promise<void> {
  try {
    await sampleOnce();
    if (Date.now() - lastPrune > 3_600_000) {
      for (const store of stores.values())
        await store.prune(new Date(Date.now() - KEEP_HOURS * 3_600_000).toISOString());
      lastPrune = Date.now();
    }
  } catch (err) {
    // One failed sample leaves a gap; the next one carries on.
    console.error(`${new Date().toISOString()} sample failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log(`Sampling CoinGecko derivatives (perps) ${once ? "once" : `every ${every} min`}:`);
for (const [coin, store] of stores) console.log(`  ${coin} → ${store.path}`);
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
