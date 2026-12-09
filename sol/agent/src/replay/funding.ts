/**
 * The funding rate for the ④ hedge's sensitivity line (DES-989). CoinGecko keeps no funding history, so the replay's
 * hedge earns no funding; the report shows what a recent rate would have changed: the rate times the short's notional
 * held over time (book.ts hedgeNotionalHours). Positive funding is longs paying shorts, so a short earns it.
 *
 * Two sources: the current open-interest-weighted rate (sol/data getDerivatives), or the average over the outside-signal
 * sampler's file (sol/data `pnpm sample`, one JSON line per sample of each venue's open interest and hourly funding).
 */
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { COIN_IDS, type CoinGeckoClient, getDerivatives, SCORING_POOLS } from "@familiar/sol-data";

export interface FundingInput {
  /** Funding per hour as a ratio (0.00001 = 0.001%/h), positive = longs pay shorts. */
  fundingHourly: number;
  /** Where it came from, for the report. */
  label: string;
  /** The coin whose perps it is (CoinGecko id). Files saved before DES-991 have none: they are SOL's. */
  coinId?: string;
}

/** The coin a funding input is for: a saved one without a coin is SOL's (DES-989 saved SOL only). */
export function fundingCoin(f: FundingInput): string {
  return f.coinId ?? COIN_IDS.sol;
}

/**
 * The coin of a sampler file, from its name (sol/data `samplesFileFor`): another coin's file ends in `-<coin id>.jsonl`,
 * SOL's has no suffix. The samples themselves do not name the coin.
 */
export function samplerFileCoin(path: string): { coinId: string; symbol: string } {
  const name = basename(path);
  for (const pool of Object.values(SCORING_POOLS)) {
    if (pool.base.coinId !== COIN_IDS.sol && name.endsWith(`-${pool.base.coinId}.jsonl`))
      return { coinId: pool.base.coinId, symbol: pool.base.symbol };
  }
  return { coinId: COIN_IDS.sol, symbol: "SOL" };
}

/** The current perp funding of a coin (default SOL; JUP for a JUP/USDC replay, DES-991), open-interest weighted. */
export async function fetchFunding(
  client: CoinGeckoClient,
  coin: { coinId: string; symbol: string } = { coinId: COIN_IDS.sol, symbol: "SOL" },
): Promise<FundingInput> {
  const d = await getDerivatives(client, { coinIds: [coin.coinId] });
  if (d.data.fundingHourly === null) throw new Error(`CoinGecko derivatives gave no ${coin.symbol} funding`);
  return {
    fundingHourly: d.data.fundingHourly,
    label: `the current ${coin.symbol} perp funding, open-interest weighted, ${d.tool} at ${d.fetchedAt}`,
    coinId: coin.coinId,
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
    if (parsed.coinId !== undefined && typeof parsed.coinId !== "string") throw new Error(`${path}: coinId`);
    return parsed;
  }
  const rates: number[] = [];
  const times: string[] = [];
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let sample: Sample;
    try {
      sample = JSON.parse(line) as Sample;
    } catch {
      continue; // a line cut short by a crash
    }
    samples.push(sample);
    const rate = weightedFunding(sample);
    if (rate === null) continue;
    rates.push(rate);
    times.push(sample.at);
  }
  if (rates.length === 0) throw new Error(`${path}: no funding samples`);
  const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
  const coin = samplerFileCoin(path);
  // The name is the only label the file has: check it against the markets' tickers ("hyperliquid:JUP-USD"), so a
  // renamed file of another coin is refused, not read as this one.
  const tickers = [...new Set(samples.flatMap((s) => Object.keys(s.markets ?? {})))];
  const of = (symbol: string) => tickers.some((k) => new RegExp(`:${symbol}(?![A-Za-z])`, "i").test(k));
  const other = Object.values(SCORING_POOLS)
    .map((p) => p.base.symbol)
    .find((s) => s !== coin.symbol && of(s));
  if (!of(coin.symbol) && other)
    throw new Error(`${path}: the file name says ${coin.symbol}, its markets are ${other}'s (a renamed sampler file?)`);
  return {
    fundingHourly: mean,
    label: `the mean of ${rates.length} sampled ${coin.symbol} perp funding rates, open-interest weighted, CoinGecko derivatives ${times[0]} to ${times.at(-1)}`,
    coinId: coin.coinId,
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
