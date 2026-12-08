import { appendFile, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PerpSummary } from "../derivatives.ts";

/**
 * Derivatives samples over time (DES-970). CoinGecko's /derivatives answers with the open interest and funding of
 * right now and keeps no history, so the open interest change over an hour and the 7-day funding average exist only
 * once we have sampled them ourselves. Each sample keeps every market on its own (venue and market), so a venue that
 * drops out of one answer does not look like open interest vanishing: changes compare the markets both samples have.
 */

export interface MarketSample {
  openInterestUsd: number | null;
  /** Funding per hour, ratio; null when the venue's funding interval is not known. */
  fundingHourly: number | null;
}

export interface DerivativeSample {
  /** ISO time CoinGecko answered (the envelope's fetchedAt). */
  at: string;
  /** Keyed "exchange:symbol", e.g. "hyperliquid:SOL-USD" (one venue can list several SOL markets). */
  markets: Record<string, MarketSample>;
}

/** Where samples live between runs. */
export interface SampleStore {
  load(): Promise<DerivativeSample[]>;
  append(sample: DerivativeSample): Promise<void>;
  /** Keep only samples at or after this ISO time. */
  prune(keepFrom: string): Promise<void>;
}

/** Samples kept: a little over the 7-day funding window. */
export const KEEP_HOURS = 8 * 24;

export function sampleFrom(at: string, summary: PerpSummary): DerivativeSample {
  const markets: Record<string, MarketSample> = {};
  for (const t of summary.tickers) {
    markets[`${t.exchangeId}:${t.symbol}`] = { openInterestUsd: t.openInterestUsd, fundingHourly: t.fundingHourly };
  }
  return { at, markets };
}

export class MemorySampleStore implements SampleStore {
  #samples: DerivativeSample[] = [];
  constructor(samples: readonly DerivativeSample[] = []) {
    this.#samples = [...samples];
  }
  async load(): Promise<DerivativeSample[]> {
    return [...this.#samples];
  }
  async append(sample: DerivativeSample): Promise<void> {
    this.#samples.push(sample);
  }
  async prune(keepFrom: string): Promise<void> {
    const from = Date.parse(keepFrom);
    this.#samples = this.#samples.filter((s) => Date.parse(s.at) >= from);
  }
}

/**
 * One JSON sample per line. A torn last line (a crash mid-write) is skipped, not fatal. One writer per file: prune
 * rewrites it, so a second writer's append could be lost (read another writer's file with `ReadOnlySampleStore`).
 */
export class FileSampleStore implements SampleStore {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async load(): Promise<DerivativeSample[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: DerivativeSample[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const s = JSON.parse(line) as DerivativeSample;
        if (typeof s.at === "string" && typeof s.markets === "object" && s.markets !== null) out.push(s);
      } catch {
        // A partly written line.
      }
    }
    return out;
  }
  async append(sample: DerivativeSample): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    // After a crash mid-write the file ends in a torn line: start a new one so this sample is not glued onto it.
    const lead = (await endsWithNewline(this.path)) ? "" : "\n";
    await appendFile(this.path, `${lead}${JSON.stringify(sample)}\n`);
  }
  async prune(keepFrom: string): Promise<void> {
    const all = await this.load();
    const from = Date.parse(keepFrom);
    const kept = all.filter((s) => Date.parse(s.at) >= from);
    if (kept.length === all.length) return;
    await writeFile(this.path, kept.map((s) => `${JSON.stringify(s)}\n`).join(""));
  }
}

/** Reads another process's samples (the sampler's file) without writing to it. */
export class ReadOnlySampleStore implements SampleStore {
  readonly #inner: SampleStore;
  constructor(inner: SampleStore) {
    this.#inner = inner;
  }
  load(): Promise<DerivativeSample[]> {
    return this.#inner.load();
  }
  async append(): Promise<void> {}
  async prune(): Promise<void> {}
}

/** True for a missing or empty file too: nothing to separate from. */
async function endsWithNewline(path: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  } finally {
    await handle?.close();
  }
}

export interface OpenInterestChange {
  /** Ratio: +0.24 = +24%. */
  change: number;
  fromAt: string;
  toAt: string;
  fromUsd: number;
  toUsd: number;
  /** Markets in both samples. */
  markets: number;
}

/** How far a past sample may sit from the exact hour mark and still count. Sampling every 5 min keeps well inside. */
export const MATCH_TOLERANCE_MIN = 10;

/**
 * Open interest change over `hours`, from the newest sample back to the sample nearest `hours` earlier (within
 * MATCH_TOLERANCE_MIN). Null when there is no such sample or no market in common.
 */
export function openInterestChange(samples: readonly DerivativeSample[], hours = 1): OpenInterestChange | null {
  const sorted = byTime(samples);
  const to = sorted.at(-1);
  if (to === undefined) return null;
  const target = Date.parse(to.at) - hours * 3_600_000;
  let from: DerivativeSample | undefined;
  let best = Number.POSITIVE_INFINITY;
  for (const s of sorted) {
    const off = Math.abs(Date.parse(s.at) - target);
    if (off < best) {
      best = off;
      from = s;
    }
  }
  if (from === undefined || from === to || best > MATCH_TOLERANCE_MIN * 60_000) return null;
  let fromUsd = 0;
  let toUsd = 0;
  let markets = 0;
  for (const [key, now] of Object.entries(to.markets)) {
    const then = from.markets[key];
    if (then?.openInterestUsd == null || now.openInterestUsd === null) continue;
    fromUsd += then.openInterestUsd;
    toUsd += now.openInterestUsd;
    markets++;
  }
  if (markets === 0 || fromUsd <= 0) return null;
  return { change: toUsd / fromUsd - 1, fromAt: from.at, toAt: to.at, fromUsd, toUsd, markets };
}

/** Funding per hour over the markets with a known interval, weighted by open interest; null when none. */
export function weightedFunding(sample: DerivativeSample): number | null {
  let weighted = 0;
  let weight = 0;
  for (const m of Object.values(sample.markets)) {
    if (m.fundingHourly === null || m.openInterestUsd === null || m.openInterestUsd <= 0) continue;
    weighted += m.fundingHourly * m.openInterestUsd;
    weight += m.openInterestUsd;
  }
  return weight > 0 ? weighted / weight : null;
}

export interface FundingAverage {
  /** Funding per hour, ratio, averaged over time. */
  hourly: number;
  /** How many hours the average covers: 168 once there are 7 days of samples, fewer before. */
  windowHours: number;
  fromAt: string;
  toAt: string;
  samples: number;
}

/** The longest gap between samples that still counts as covered. */
export const MAX_GAP_HOURS = 6;
/** The funding average reaches back this far at most. */
export const FUNDING_WINDOW_DAYS = 7;
/** Below this much unbroken history there is no average (null): a few hours say little about "normal" funding. */
export const MIN_FUNDING_HOURS = 24;

/**
 * Time-weighted average of the open-interest-weighted funding over the newest unbroken run of samples (no gap over
 * MAX_GAP_HOURS), at most `days` long. Before `days` of samples exist it is the average of what has been collected,
 * and `windowHours` says how long that is, so the screen can say "24 h average" rather than "7-day". Null under
 * `minHours`.
 */
export function fundingAverage(
  samples: readonly DerivativeSample[],
  days = FUNDING_WINDOW_DAYS,
  minHours = MIN_FUNDING_HOURS,
): FundingAverage | null {
  const run = fundingRun(samples, days);
  const first = run[0];
  const last = run.at(-1);
  if (first === undefined || last === undefined) return null;
  const span = Date.parse(last.at) - Date.parse(first.at);
  if (span < minHours * 3_600_000) return null;
  let area = 0;
  for (let k = 1; k < run.length; k++) {
    const a = run[k - 1] as DerivativeSample;
    const b = run[k] as DerivativeSample;
    // Trapezoids: irregular sampling does not tilt the average toward busy stretches.
    area +=
      (((weightedFunding(a) as number) + (weightedFunding(b) as number)) / 2) * (Date.parse(b.at) - Date.parse(a.at));
  }
  return { hourly: area / span, windowHours: span / 3_600_000, fromAt: first.at, toAt: last.at, samples: run.length };
}

/**
 * The newest unbroken run of samples with funding: walking back from the newest while samples are at most
 * MAX_GAP_HOURS apart and inside the window.
 */
function fundingRun(samples: readonly DerivativeSample[], days = FUNDING_WINDOW_DAYS): DerivativeSample[] {
  const sorted = byTime(samples).filter((s) => weightedFunding(s) !== null);
  const last = sorted.at(-1);
  if (last === undefined) return [];
  const start = Date.parse(last.at) - days * 86_400_000;
  let i = sorted.length - 1;
  while (i > 0) {
    const prev = sorted[i - 1] as DerivativeSample;
    const cur = sorted[i] as DerivativeSample;
    if (Date.parse(cur.at) - Date.parse(prev.at) > MAX_GAP_HOURS * 3_600_000) break;
    if (Date.parse(prev.at) < start) break;
    i--;
  }
  return sorted.slice(i);
}

/** Hours of unbroken funding history behind the newest sample: what the funding average can use. */
export function fundingRunHours(samples: readonly DerivativeSample[]): number {
  const run = fundingRun(samples);
  const first = run[0];
  const last = run.at(-1);
  return first === undefined || last === undefined ? 0 : (Date.parse(last.at) - Date.parse(first.at)) / 3_600_000;
}

/** Hours from the oldest to the newest sample: how much history has been collected. */
export function historyHours(samples: readonly DerivativeSample[]): number {
  const sorted = byTime(samples);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return 0;
  return (Date.parse(last.at) - Date.parse(first.at)) / 3_600_000;
}

function byTime(samples: readonly DerivativeSample[]): DerivativeSample[] {
  return [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
