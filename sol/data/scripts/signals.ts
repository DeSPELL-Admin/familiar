/**
 * One outside-signals check against live mainnet data (DES-970): CoinGecko derivatives now, the samples the sampler
 * has collected (read only), and the last day of 1-minute candles from the mainnet Orca SOL/USDC pool.
 *
 *   pnpm -C sol/data signals                         # the sampler's default file
 *   pnpm -C sol/data signals -- --file /path/to/samples.jsonl
 */
import { CoinGeckoClient } from "../src/client.ts";
import { FileSampleStore, ReadOnlySampleStore } from "../src/signals/history.ts";
import { SignalWatcher } from "../src/signals/watch.ts";
import { COINGECKO_ATTRIBUTION } from "../src/sourced.ts";
import { DEFAULT_SAMPLES_FILE } from "./sample-derivatives-file.ts";

const args = process.argv.slice(2).filter((a) => a !== "--");
const i = args.indexOf("--file");
const file = (i >= 0 ? args[i + 1] : undefined) ?? process.env.SOL_SIGNALS_SAMPLES ?? DEFAULT_SAMPLES_FILE;

const client = new CoinGeckoClient();
const started = Date.now();
const out = await new SignalWatcher(client, new ReadOnlySampleStore(new FileSampleStore(file))).check();
const d = out.data;
const pct = (r: number | null, dp = 1) =>
  r === null ? "—" : `${r >= 0 ? "+" : "−"}${(Math.abs(r) * 100).toFixed(dp)}%`;

console.log(`Outside signals · ${out.fetchedAt} · samples ${file} (${d.historyHours.toFixed(1)} h)`);
console.log(
  `  SOL perp open interest   $${(d.openInterestUsd / 1e6).toFixed(1)}M · ${pct(d.openInterestChange1h)} in 1h`,
);
console.log(
  `  Funding                  ${pct(d.fundingHourly, 4)} / h · ${
    d.fundingAverage === null
      ? "no average yet"
      : `${pct(d.fundingAverage.hourly, 4)} / h over ${Math.round(d.fundingAverage.windowHours)} h`
  }`,
);
const v = d.volatility;
const vol = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(2)}%`);
console.log(
  `  Volatility · 1m candles  ${vol(v?.lastHourHourly ?? null)} / h last hour · day ${vol(v?.dayHourly ?? null)} (${v?.candlesLastHour ?? 0} / ${v?.candlesDay ?? 0} candles)`,
);
for (const s of d.signals) {
  const value = s.value === null ? "—" : s.kind === "open-interest" ? pct(s.value) : `${s.value.toFixed(2)}×`;
  console.log(
    `  ${s.on ? "ON " : "off"} ${s.kind.padEnd(14)} ${value.padStart(8)} (threshold ${s.threshold})  ${s.text ?? s.waiting ?? ""}`,
  );
}
console.log(d.wake.on ? `WAKE · Woke on: ${d.wake.detail}` : "NO WAKE · the council keeps its schedule");
console.log(
  `run ${new Date(started).toISOString()}, ${Math.round((Date.now() - started) / 1000)} s. ${COINGECKO_ATTRIBUTION}.`,
);
