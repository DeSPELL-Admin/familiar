/**
 * Market signals outside the pool (DES-933), read from public APIs that need no key:
 *
 *   Hyperliquid  POST https://api.hyperliquid.xyz/info
 *                `metaAndAssetCtxs`: the HBAR perp's funding rate (per hour), open interest (coins) and mark price;
 *                `fundingHistory`: its hourly funding over the last 7 days, for the average.
 *                Docs: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint (1200 weight a
 *                minute per IP; these requests weigh about 20 each, so a read a minute is far inside it).
 *   Coinbase     GET https://api.exchange.coinbase.com/products/HBAR-USD/ticker, the last HBAR-USD trade.
 *                Docs: https://docs.cdp.coinbase.com/exchange/reference/exchangerestapi_getproductticker
 *   Calendar     the scheduled releases in calendar.ts (ours).
 *
 * Each source is read on its own, at most once a minute (the funding history every 30 minutes), when the wake loop
 * asks; a source that fails or answers nonsense drops only its own signals, and a value older than 10 minutes counts
 * as missing. Nothing here is kept across a restart: the next read refills it, and the open-interest change needs an
 * hour of reads first.
 */
import {
  type ChainKey,
  type OutsideRead,
  type OutsideSignal,
  type OutsideSource,
  outsideSignalKey,
} from "@familiar/shared";
import type { ExtraSignal } from "../collector/wake.ts";
import type { SignalSource } from "../collector/watcher.ts";
import { type BaseCurrency, poolToReferencePrice } from "../replayer/pool-math.ts";
import { CALENDAR, type CalendarEvent } from "./calendar.ts";

export const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";
export const COINBASE_TICKER_URL = "https://api.exchange.coinbase.com/products/HBAR-USD/ticker";

/** The coin each source quotes. */
const COIN = "HBAR";

/** Where each signal turns on (alerts). */
export const OUTSIDE_LINES = {
  /** Funding: at least this per hour either way (0.005% an hour, four times Hyperliquid's base rate) ... */
  fundingPerHour: 0.00005,
  /** ... and at least this many times the size of the 7-day average (twice the hourly line without an average). */
  fundingVsAverage: 3,
  /** Open interest: changed this much (either way) in the last hour. */
  openInterest1h: 0.2,
  /** Pool price this far from the exchange price, either way (three quarters of Nyx's 2% reference limit). */
  spotGap: 0.015,
  /** A scheduled release from this many hours before it ... */
  eventBeforeHours: 6,
  /** ... until this many hours after it. */
  eventAfterHours: 1,
} as const;

/** How often each source is read, and how soon a failed read is tried again. */
const READ_MS = 60_000;
const HISTORY_READ_MS = 30 * 60_000;
const RETRY_MS = 60_000;
/** A value older than this counts as missing (the funding average: older than two of its reads). */
const MAX_AGE_MS = 10 * 60_000;
const HISTORY_MAX_AGE_MS = 2 * HISTORY_READ_MS + MAX_AGE_MS;
const TIMEOUT_MS = 8_000;
/** Funding rows the 7-day average needs at least (a day of hours). */
const MIN_HISTORY_ROWS = 24;
/** The open-interest change compares with the read closest to an hour back, between these ages. */
const OI_BACK_MIN_MS = 55 * 60_000;
const OI_BACK_MAX_MS = 65 * 60_000;
/** Events further ahead than this are not shown. */
const EVENT_HORIZON_HOURS = 30 * 24;

export interface OutsideValues {
  /** Funding rate per hour, and when it was read (wall ms). */
  funding: { rate: number; at: number } | null;
  /** The 7-day average funding rate per hour. */
  fundingAverage: { rate: number; at: number } | null;
  /** Open interest in coins and USD; its change over the last hour once an hour of reads exists. */
  openInterest: { coins: number; usd: number; change1h: number | null; at: number } | null;
  /** The exchange's HBAR-USD price. */
  spot: { price: number; at: number } | null;
  /** Sources with no usable value now. */
  failed: OutsideSource[];
}

export interface OutsideFeedOptions {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  calendar?: readonly CalendarEvent[];
}

type Part = "ctx" | "history" | "spot";

/** The outside sources, read when asked (at most once a minute each) and kept in memory. */
export class OutsideFeed {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #calendar: readonly CalendarEvent[];
  #ctx: { funding: number; coins: number; mark: number; at: number } | null = null;
  #history: { rate: number; at: number } | null = null;
  #spot: { price: number; at: number } | null = null;
  /** Open-interest reads (coins) of the last ~hour, oldest first. */
  #oi: { at: number; coins: number }[] = [];
  readonly #next: Record<Part, number> = { ctx: 0, history: 0, spot: 0 };
  /** Parts failing now, logged once until they read again. */
  readonly #failing = new Set<Part>();
  #inflight: Promise<void> | null = null;

  constructor(options: OutsideFeedOptions = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((line) => console.log(`[outside] ${line}`));
    this.#calendar = options.calendar ?? CALENDAR;
  }

  /** Reads every source that is due. Never rejects: a failed source is logged and left as it was. */
  refresh(): Promise<void> {
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async #refresh(): Promise<void> {
    const now = this.#now();
    const due = (Object.keys(this.#next) as Part[]).filter((p) => now >= this.#next[p]);
    await Promise.all(due.map((p) => this.#read(p, now)));
  }

  async #read(part: Part, now: number): Promise<void> {
    try {
      if (part === "ctx") await this.#readCtx(now);
      else if (part === "history") await this.#readHistory(now);
      else await this.#readSpot(now);
      this.#next[part] = now + (part === "history" ? HISTORY_READ_MS : READ_MS);
      if (this.#failing.delete(part)) this.#log(`${PART_NAME[part]} read again`);
    } catch (error) {
      this.#next[part] = now + RETRY_MS;
      if (this.#failing.has(part)) return;
      this.#failing.add(part);
      const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
      this.#log(`${PART_NAME[part]} could not be read (${why}); its signals are left out until it reads again`);
    }
  }

  async #post(body: Record<string, unknown>): Promise<unknown> {
    const res = await this.#fetch(HYPERLIQUID_INFO_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async #readCtx(now: number): Promise<void> {
    const raw = await this.#post({ type: "metaAndAssetCtxs" });
    if (!Array.isArray(raw) || raw.length < 2) throw new Error("unexpected metaAndAssetCtxs answer");
    const [meta, ctxs] = raw as [unknown, unknown];
    const universe = (meta as { universe?: unknown })?.universe;
    if (!Array.isArray(universe) || !Array.isArray(ctxs)) throw new Error("unexpected metaAndAssetCtxs answer");
    const index = universe.findIndex((u) => (u as { name?: unknown })?.name === COIN);
    const ctx = ctxs[index] as Record<string, unknown> | undefined;
    if (index < 0 || !ctx) throw new Error(`no ${COIN} perp`);
    const funding = numberOf(ctx.funding);
    const coins = numberOf(ctx.openInterest);
    const mark = numberOf(ctx.markPx);
    if (!Number.isFinite(funding) || !(coins >= 0) || !(mark > 0) || Math.abs(funding) > 0.05) {
      throw new Error(`unusable ${COIN} numbers`);
    }
    this.#ctx = { funding, coins, mark, at: now };
    this.#oi = [...this.#oi.filter((s) => now - s.at <= OI_BACK_MAX_MS), { at: now, coins }];
  }

  async #readHistory(now: number): Promise<void> {
    const startTime = now - 7 * 24 * 3_600_000;
    const raw = await this.#post({ type: "fundingHistory", coin: COIN, startTime });
    if (!Array.isArray(raw)) throw new Error("unexpected fundingHistory answer");
    const rates = raw
      .filter((r) => numberOf((r as { time?: unknown })?.time) >= startTime)
      .map((r) => numberOf((r as { fundingRate?: unknown })?.fundingRate))
      .filter((x) => Number.isFinite(x) && Math.abs(x) <= 0.05);
    if (rates.length < MIN_HISTORY_ROWS) throw new Error(`only ${rates.length} funding rows`);
    this.#history = { rate: rates.reduce((s, x) => s + x, 0) / rates.length, at: now };
  }

  async #readSpot(now: number): Promise<void> {
    const res = await this.#fetch(COINBASE_TICKER_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const price = numberOf(((await res.json()) as { price?: unknown })?.price);
    if (!(price > 0) || !Number.isFinite(price)) throw new Error("no price");
    this.#spot = { price, at: now };
  }

  /** What the sources hold now, without anything stale. */
  values(): OutsideValues {
    const now = this.#now();
    const ctx = this.#ctx && now - this.#ctx.at <= MAX_AGE_MS ? this.#ctx : null;
    const spot = this.#spot && now - this.#spot.at <= MAX_AGE_MS ? this.#spot : null;
    const history = this.#history && now - this.#history.at <= HISTORY_MAX_AGE_MS ? this.#history : null;
    const failed: OutsideSource[] = [];
    if (!ctx) failed.push("hyperliquid");
    if (!spot) failed.push("coinbase");
    let change1h: number | null = null;
    if (ctx) {
      const hourOff = (s: { at: number }) => Math.abs(ctx.at - s.at - 3_600_000);
      const back = this.#oi
        .filter((s) => ctx.at - s.at >= OI_BACK_MIN_MS && ctx.at - s.at <= OI_BACK_MAX_MS)
        .sort((a, b) => hourOff(a) - hourOff(b))[0];
      if (back && back.coins > 0) change1h = ctx.coins / back.coins - 1;
    }
    return {
      funding: ctx ? { rate: ctx.funding, at: ctx.at } : null,
      fundingAverage: history,
      openInterest: ctx ? { coins: ctx.coins, usd: ctx.coins * ctx.mark, change1h, at: ctx.at } : null,
      spot,
      failed,
    };
  }

  /** The signals now, the pool-vs-exchange gap at this pool price (USD per HBAR). */
  read(poolPrice: number | null): OutsideRead {
    return outsideRead(this.values(), poolPrice, this.#now(), this.#calendar);
  }
}

const PART_NAME: Record<Part, string> = {
  ctx: "Hyperliquid HBAR perp",
  history: "Hyperliquid funding history",
  spot: "Coinbase HBAR-USD",
};

export function fundingAlert(rate: number, average: number | null): boolean {
  const size = Math.abs(rate);
  if (size < OUTSIDE_LINES.fundingPerHour) return false;
  return average === null
    ? size >= 2 * OUTSIDE_LINES.fundingPerHour
    : size >= OUTSIDE_LINES.fundingVsAverage * Math.abs(average);
}

/** The next release on the calendar, or the last one if it came out within `eventAfterHours`. */
export function nextEvent(
  calendar: readonly CalendarEvent[],
  now: number,
): { event: CalendarEvent; hours: number } | null {
  let best: { event: CalendarEvent; hours: number } | null = null;
  for (const event of calendar) {
    const at = Date.parse(event.at);
    if (Number.isNaN(at)) continue;
    const hours = (at - now) / 3_600_000;
    if (hours < -OUTSIDE_LINES.eventAfterHours || hours > EVENT_HORIZON_HOURS) continue;
    if (!best || hours < best.hours) best = { event, hours };
  }
  return best;
}

/** The outside signals from the values: each with its alert, the gap measured at this pool price (USD per HBAR). */
export function outsideRead(
  values: OutsideValues,
  poolPrice: number | null,
  now: number,
  calendar: readonly CalendarEvent[] = CALENDAR,
): OutsideRead {
  const signals: OutsideSignal[] = [];
  const times: number[] = [];
  if (values.funding) {
    const average = values.fundingAverage?.rate ?? null;
    signals.push({
      id: "funding",
      value: values.funding.rate,
      baseline: average,
      alert: fundingAlert(values.funding.rate, average),
    });
    times.push(values.funding.at);
  }
  const oi = values.openInterest;
  if (oi && oi.change1h !== null) {
    signals.push({
      id: "open-interest",
      value: oi.change1h,
      baseline: oi.usd,
      alert: Math.abs(oi.change1h) >= OUTSIDE_LINES.openInterest1h,
    });
    times.push(oi.at);
  }
  if (values.spot && poolPrice !== null && poolPrice > 0 && Number.isFinite(poolPrice)) {
    const gap = poolPrice / values.spot.price - 1;
    signals.push({
      id: "spot-gap",
      value: gap,
      baseline: values.spot.price,
      alert: Math.abs(gap) >= OUTSIDE_LINES.spotGap,
    });
    times.push(values.spot.at);
  }
  const next = nextEvent(calendar, now);
  if (next) {
    signals.push({
      id: "event",
      value: next.hours,
      baseline: null,
      alert: next.hours <= OUTSIDE_LINES.eventBeforeHours,
      name: next.event.name,
    });
  }
  return { at: new Date(times.length ? Math.min(...times) : now).toISOString(), signals, failed: values.failed };
}

/** A number from a JSON string or number; anything else (null, "", an array) is NaN, not 0. */
function numberOf(x: unknown): number {
  if (typeof x === "number") return x;
  return typeof x === "string" && x.trim() !== "" ? Number(x) : Number.NaN;
}

const pct = (x: number, digits: number) => `${(x * 100).toFixed(digits)}%`;
const signed = (x: number, digits: number) => `${x >= 0 ? "+" : "−"}${pct(Math.abs(x), digits)}`;

function inHours(hours: number): string {
  if (hours < 0) return `out ${Math.max(1, Math.round(-hours * 60))} min ago`;
  if (hours < 1) return `in ${Math.max(1, Math.round(hours * 60))} min`;
  return hours >= 48 ? `in ${Math.round(hours / 24)} days` : `in ${Math.round(hours)}h`;
}

/** The "Woke on" chip text of a signal: numbers we computed and our own event names only. */
export function outsideWakeOn(s: OutsideSignal): string {
  switch (s.id) {
    case "funding": {
      if (s.baseline === null || s.baseline === 0) return `funding ${signed(s.value * 8, 3)} per 8h`;
      const times = Math.abs(s.value) / Math.abs(s.baseline);
      return `funding ${times.toFixed(times >= 10 ? 0 : 1)}× its 7-day average`;
    }
    case "open-interest":
      return `open interest ${signed(s.value, 0)} in 1h`;
    case "spot-gap":
      return `pool ${pct(Math.abs(s.value), 1)} ${s.value < 0 ? "below" : "above"} Coinbase`;
    case "event":
      return `${s.name ?? "scheduled release"} ${inHours(s.value)}`;
  }
}

function outsideDetail(s: OutsideSignal): string {
  const L = OUTSIDE_LINES;
  switch (s.id) {
    case "funding":
      return `Hyperliquid HBAR funding ${signed(s.value, 4)}/h, 7-day average ${s.baseline === null ? "unavailable" : `${signed(s.baseline, 4)}/h`} (alert at ${pct(L.fundingPerHour, 4)}/h and ${L.fundingVsAverage}x the average)`;
    case "open-interest":
      return `Hyperliquid HBAR open interest ${signed(s.value, 1)} in the last hour (alert at ${pct(L.openInterest1h, 0)})`;
    case "spot-gap":
      return `pool ${signed(s.value, 2)} vs Coinbase HBAR-USD ${s.baseline} (alert at ${pct(L.spotGap, 1)})`;
    case "event":
      return `${s.name ?? "scheduled release"} ${inHours(s.value)} (alert from ${L.eventBeforeHours}h before to ${L.eventAfterHours}h after)`;
  }
}

/** The wake check's extra signals for a read: one per outside signal, on while it is past its alert line. */
export function outsideWakeSignals(read: OutsideRead): ExtraSignal[] {
  return read.signals.map((s) => ({
    id: outsideSignalKey(s.id),
    reason: "outside",
    on: s.alert,
    wakeOn: outsideWakeOn(s),
    detail: outsideDetail(s),
  }));
}

/**
 * The wake loop's source of outside signals, for the chains listed (Hedera; the Unichain replay has none), with each
 * chain's base currency to read its pool price as USD per HBAR.
 */
export function outsideSignalSource(feed: OutsideFeed, bases: Partial<Record<ChainKey, BaseCurrency>>): SignalSource {
  return async (chain, _vault, snapshot) => {
    const base = bases[chain];
    if (!base) return [];
    await feed.refresh();
    return outsideWakeSignals(feed.read(poolToReferencePrice(snapshot.price, base)));
  };
}

/** What the council reads outside the pool (`CouncilPorts.outside`). */
export interface OutsidePort {
  /** Whether the chain's vaults have outside signals at all. */
  covers(chain: ChainKey): boolean;
  /** The signals now, the gap measured at this pool price (quote per base). */
  read(chain: ChainKey, poolPrice: number): Promise<OutsideRead>;
}

export function outsidePort(feed: OutsideFeed, chains: readonly ChainKey[]): OutsidePort {
  return {
    covers: (chain) => chains.includes(chain),
    read: async (chain, poolPrice) => {
      if (!chains.includes(chain)) throw new Error(`no outside signals for ${chain}`);
      await feed.refresh();
      return feed.read(poolPrice);
    },
  };
}
