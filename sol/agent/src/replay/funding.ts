/**
 * The funding rate for the ④ hedge's sensitivity line (DES-989). CoinGecko keeps no funding history, so the replay's
 * hedge earns no funding; the report shows what a recent rate would have changed: the rate times the short's notional
 * held over time (book.ts hedgeNotionalHours). Positive funding is longs paying shorts, so a short earns it.
 *
 * Two sources: the current open-interest-weighted rate (sol/data getDerivatives), or the average over the outside-signal
 * sampler's file (sol/data `pnpm sample`, one JSON line per sample of each venue's open interest and hourly funding).
 */
import { readFile, writeFile } from "node:fs/promises";
import { type CoinGeckoClient, getDerivatives } from "@familiar/sol-data";

export interface FundingInput {
  /** Funding per hour as a ratio (0.00001 = 0.001%/h), positive = longs pay shorts. */
  fundingHourly: number;
  /** Where it came from, for the report. */
  label: string;
}

export async function fetchFunding(client: CoinGeckoClient): Promise<FundingInput> {
  const d = await getDerivatives(client);
  if (d.data.fundingHourly === null) throw new Error("CoinGecko derivatives gave no funding");
  return {
    fundingHourly: d.data.fundingHourly,
    label: `the current SOL perp funding, open-interest weighted, ${d.tool} at ${d.fetchedAt}`,
  };
}

export async function writeFunding(path: string, funding: FundingInput): Promise<void> {
  await writeFile(path, `${JSON.stringify(funding)}\n`);
}

interface Sample {
  at: string;
  markets: Record<string, { openInterestUsd: number | null; fundingHourly: number | null }>;
}

/** A saved FundingInput (.json), or the sampler's file (.jsonl): the mean of each sample's open-interest-weighted rate. */
export async function readFunding(path: string): Promise<FundingInput> {
  const text = await readFile(path, "utf8");
  if (!path.endsWith(".jsonl")) {
    const parsed = JSON.parse(text) as FundingInput;
    if (typeof parsed.fundingHourly !== "number" || typeof parsed.label !== "string")
      throw new Error(`${path}: no fundingHourly`);
    return parsed;
  }
  const rates: number[] = [];
  const times: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let sample: Sample;
    try {
      sample = JSON.parse(line) as Sample;
    } catch {
      continue; // a line cut short by a crash
    }
    const rate = weightedFunding(sample);
    if (rate === null) continue;
    rates.push(rate);
    times.push(sample.at);
  }
  if (rates.length === 0) throw new Error(`${path}: no funding samples`);
  const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
  return {
    fundingHourly: mean,
    label: `the mean of ${rates.length} sampled SOL perp funding rates, open-interest weighted, CoinGecko derivatives ${times[0]} to ${times.at(-1)}`,
  };
}

export function weightedFunding(sample: Sample): number | null {
  let weighted = 0;
  let weight = 0;
  for (const m of Object.values(sample.markets ?? {})) {
    // A missing or non-number field (a sampler version that left it out) skips that market, not the mean.
    if (typeof m.fundingHourly !== "number" || !Number.isFinite(m.fundingHourly)) continue;
    if (typeof m.openInterestUsd !== "number" || !(m.openInterestUsd > 0)) continue;
    weighted += m.fundingHourly * m.openInterestUsd;
    weight += m.openInterestUsd;
  }
  return weight > 0 ? weighted / weight : null;
}
