import type { CoinGeckoClient } from "../client.ts";
import { getDerivatives } from "../derivatives.ts";
import { COIN_IDS, type PoolRef } from "../pools.ts";
import { scored } from "../scoring/context.ts";
import type { Sourced } from "../sourced.ts";
import {
  type DerivativeSample,
  type FundingAverage,
  fundingAverage,
  fundingRunHours,
  historyHours,
  KEEP_HOURS,
  type OpenInterestChange,
  openInterestChange,
  type SampleStore,
  sampleFrom,
} from "./history.ts";
import { getVolatility, type VolatilityReading } from "./volatility.ts";

/**
 * Outside signals that wake the council between its scheduled meetings (DES-970): the vault's coin's perp open interest
 * (SOL, or JUP for a JUP/USDC vault, DES-991) jumping or dropping within an hour, funding far from its average, and the pool's volatility well above the day's. A signal
 * only wakes the council and makes it more careful; nothing here raises a limit, and a signal without enough history
 * behind it (null) never wakes anything.
 */

export interface WakeThresholds {
  /** Open interest change within an hour, either way, ratio. 0.2 = ±20% (the council's RISK_OI_CHANGE). */
  openInterestChange1h: number;
  /** Funding now over its average, in size. 3 = 3× (the council's RISK_FUNDING_MULTIPLE). */
  fundingMultiple: number;
  /** Funding per hour must be at least this big for the multiple to count: 3× of almost nothing is noise. */
  minFundingHourly: number;
  /** The average must be at least this big in size to divide by: near zero, any normal funding is a huge multiple. */
  minAverageFundingHourly: number;
  /** Last hour's volatility over the day's, on the same 1-minute candles. */
  volatilityMultiple: number;
}

export const WAKE_THRESHOLDS: WakeThresholds = {
  openInterestChange1h: 0.2,
  fundingMultiple: 3,
  // 0.001%/h, a little under SOL perps' usual 0.00125%/h.
  minFundingHourly: 0.00001,
  // 0.0002%/h: a sixth of the usual rate.
  minAverageFundingHourly: 0.000002,
  volatilityMultiple: 2,
};

/** The same signal wakes again only after it went off and came back, or after this long. */
export const REWAKE_MINUTES = 60;

export type SignalKind = "open-interest" | "funding" | "volatility";

export interface Signal {
  kind: SignalKind;
  on: boolean;
  /** The measured value: OI change (ratio), funding multiple, volatility multiple. Null without enough data. */
  value: number | null;
  threshold: number;
  /** The wake chip's words when on: "open interest +24% in 1h". */
  text: string | null;
  /** Why there is no value yet, in plain words; null when there is one. */
  waiting: string | null;
}

export interface OutsideSignals {
  /** The CoinGecko coin whose perps these are ("solana", "jupiter-exchange-solana"). */
  coinId: string;
  /** The coin's perp open interest now, USD, across the venues CoinGecko reports. */
  openInterestUsd: number;
  /** Open interest change over the last hour, ratio, on the markets both samples have. */
  openInterestChange1h: number | null;
  /** Funding per hour now, ratio, open-interest weighted (positive = longs pay shorts). */
  fundingHourly: number | null;
  /**
   * Funding per hour averaged over the collected samples: 7 days once there are 7, the hours collected before that
   * (24 at least). `windowHours` belongs on the screen: "3.1× its 26-hour average".
   */
  fundingAverage: { hourly: number; windowHours: number } | null;
  /** |funding now| / |average|; null without an average. */
  fundingVsAverage: number | null;
  volatility: VolatilityReading | null;
  signals: Signal[];
  /** A signal is on: the council should be more careful. Never a reason to raise a limit. */
  risk: boolean;
  /**
   * Whether to wake the council now. `detail` is the chip's words, the first waking signal ("open interest +24% in
   * 1h"); `details` lists every waking signal, for the meeting record.
   */
  wake: { on: boolean; reason: "outside"; detail: string | null; details: string[]; kinds: SignalKind[] };
  /** Hours of derivatives samples collected. */
  historyHours: number;
}

export interface JudgeInput {
  oi: OpenInterestChange | null;
  fundingHourly: number | null;
  fundingAvg: FundingAverage | null;
  volatility: VolatilityReading | null;
  historyHours: number;
  /** Hours of unbroken funding history (no gap over 6 h): the funding average needs 24. */
  fundingRunHours?: number;
}

/** Each signal, on or off. Pure. */
export function judgeSignals(input: JudgeInput, t: WakeThresholds = WAKE_THRESHOLDS): Signal[] {
  const out: Signal[] = [];

  const oi = input.oi?.change ?? null;
  out.push({
    kind: "open-interest",
    on: oi !== null && Math.abs(oi) >= t.openInterestChange1h,
    value: oi,
    threshold: t.openInterestChange1h,
    text: oi === null ? null : `open interest ${signedPct(oi)} in 1h`,
    waiting:
      oi !== null
        ? null
        : input.historyHours < 1
          ? `Open interest change needs an hour of samples: ${Math.round(input.historyHours * 60)} min so far.`
          : "No open interest sample from an hour ago (sampling had a gap).",
  });

  const avg = input.fundingAvg;
  const now = input.fundingHourly;
  const tinyAverage = avg !== null && Math.abs(avg.hourly) < t.minAverageFundingHourly;
  const multiple = avg === null || now === null || tinyAverage ? null : Math.abs(now / avg.hourly);
  out.push({
    kind: "funding",
    on: multiple !== null && now !== null && multiple >= t.fundingMultiple && Math.abs(now) >= t.minFundingHourly,
    value: multiple,
    threshold: t.fundingMultiple,
    text:
      multiple === null || avg === null
        ? null
        : `funding ${times(multiple)} its ${windowName(avg.windowHours)} average`,
    waiting:
      now === null
        ? "No venue with a known funding interval reported funding."
        : avg === null
          ? `Funding average needs 24 h of unbroken samples: ${(input.fundingRunHours ?? input.historyHours).toFixed(1)} h so far.`
          : tinyAverage
            ? "Funding has averaged near zero, so a multiple of it means little."
            : null,
  });

  const v = input.volatility;
  const ratio = v?.ratio ?? null;
  out.push({
    kind: "volatility",
    on: ratio !== null && ratio >= t.volatilityMultiple,
    value: ratio,
    threshold: t.volatilityMultiple,
    text: ratio === null ? null : `volatility ${times(ratio)} the day's`,
    waiting:
      ratio !== null
        ? null
        : v === null
          ? "The pool's candles could not be read."
          : v.stale
            ? `The pool's newest candle is ${Math.round(v.newestAgeMin ?? 0)} min old, so the last hour cannot be measured.`
            : "Too few trades in the last hour or day to measure volatility.",
  });
  return out;
}

/** "7-day" for a full window, "26-hour" before. */
function windowName(hours: number): string {
  return hours >= 7 * 24 - 1 ? "7-day" : `${Math.round(hours)}-hour`;
}

// Shown values round toward zero, so a signal just under its threshold never reads as the threshold.
// Under 10% one decimal, so a small move does not read as "−0%".
function signedPct(r: number): string {
  const pct = Math.abs(r) * 100;
  const shown = pct < 10 ? (Math.trunc(pct * 10 + 1e-9) / 10).toFixed(1) : String(Math.trunc(pct + 1e-9));
  return `${r >= 0 ? "+" : "−"}${shown}%`;
}

function times(m: number): string {
  return `${(Math.trunc(m * 10 + 1e-9) / 10).toFixed(1)}×`;
}

export interface WatcherOptions {
  /** The mainnet pool whose volatility counts. Default ORCA_SOL_USDC. */
  pool?: PoolRef;
  /**
   * The coin whose perps are sampled and judged. Default the pool's own (`pool.base.coinId`), else SOL. The store must
   * hold this coin's samples only (`samplesFileFor`): another coin's open interest would read as a jump.
   */
  coinId?: string;
  thresholds?: WakeThresholds;
  rewakeMinutes?: number;
}

/**
 * Run `check()` between meetings (every 5 minutes suits the hour-ago match). Each check samples CoinGecko's
 * derivatives into the store, reads the day of 1-minute pool candles, judges the signals and says whether to wake the
 * council. A signal that stays on wakes again only after REWAKE_MINUTES; one that went off and came back wakes at once.
 */
export class SignalWatcher {
  readonly #client: CoinGeckoClient;
  readonly #store: SampleStore;
  readonly #o: Required<Omit<WatcherOptions, "pool">> & { pool?: PoolRef };
  /** Per kind: on at the last check, and when it last woke the council (ms). */
  readonly #state = new Map<SignalKind, { on: boolean; wokeAt: number | null }>();
  #lastPrune = 0;

  constructor(client: CoinGeckoClient, store: SampleStore, options: WatcherOptions = {}) {
    this.#client = client;
    this.#store = store;
    this.#o = {
      thresholds: options.thresholds ?? WAKE_THRESHOLDS,
      rewakeMinutes: options.rewakeMinutes ?? REWAKE_MINUTES,
      coinId: options.coinId ?? options.pool?.base.coinId ?? COIN_IDS.sol,
      ...(options.pool === undefined ? {} : { pool: options.pool }),
    };
  }

  async check(): Promise<Sourced<OutsideSignals>> {
    const derivatives = await getDerivatives(this.#client, { coinIds: [this.#o.coinId] });
    const sample = sampleFrom(derivatives.fetchedAt, derivatives.data);
    const nowMs = this.#client.now();
    if (nowMs - this.#lastPrune > 3_600_000) {
      await this.#store.prune(new Date(nowMs - KEEP_HOURS * 3_600_000).toISOString());
      this.#lastPrune = nowMs;
    }
    const samples = await this.#store.load();
    // A cached answer may come from another caller's fetch: store it unless this exact sample is already there.
    if (!samples.some((s) => s.at === sample.at)) {
      await this.#store.append(sample);
      // A read-only store writes nothing: judge with this sample all the same.
      samples.push(sample);
    }

    let volatility: Sourced<VolatilityReading> | null = null;
    try {
      volatility = await getVolatility(this.#client, this.#o.pool === undefined ? {} : { pool: this.#o.pool });
    } catch {
      // No candles: the volatility signal waits; open interest and funding still count.
    }
    const data = this.judge(
      samples,
      derivatives.data.openInterestUsd,
      derivatives.data.fundingHourly,
      volatility?.data ?? null,
      nowMs,
    );
    return scored("outside_signals", volatility === null ? [derivatives] : [derivatives, volatility], data);
  }

  /** The verdict from samples and a volatility reading, updating the re-wake state. Exposed for replays and tests. */
  judge(
    samples: readonly DerivativeSample[],
    openInterestUsd: number,
    fundingHourly: number | null,
    volatility: VolatilityReading | null,
    nowMs: number,
  ): OutsideSignals {
    const oi = openInterestChange(samples);
    const avg = fundingAverage(samples);
    const hours = historyHours(samples);
    const signals = judgeSignals(
      {
        oi,
        fundingHourly,
        fundingAvg: avg,
        volatility,
        historyHours: hours,
        fundingRunHours: fundingRunHours(samples),
      },
      this.#o.thresholds,
    );
    const waking: Signal[] = [];
    for (const s of signals) {
      const prev = this.#state.get(s.kind) ?? { on: false, wokeAt: null };
      const due = prev.wokeAt === null || nowMs - prev.wokeAt >= this.#o.rewakeMinutes * 60_000;
      const wakes = s.on && (!prev.on || due);
      if (wakes) waking.push(s);
      this.#state.set(s.kind, { on: s.on, wokeAt: wakes ? nowMs : prev.wokeAt });
    }
    const first = waking[0];
    return {
      coinId: this.#o.coinId,
      openInterestUsd,
      openInterestChange1h: oi?.change ?? null,
      fundingHourly,
      fundingAverage: avg === null ? null : { hourly: avg.hourly, windowHours: avg.windowHours },
      fundingVsAverage: signals.find((s) => s.kind === "funding")?.value ?? null,
      volatility,
      signals,
      risk: signals.some((s) => s.on),
      wake: {
        on: first !== undefined,
        reason: "outside",
        // The chip shows the first; the meeting record lists them all.
        detail: first?.text ?? null,
        details: waking.flatMap((s) => (s.text === null ? [] : [s.text])),
        kinds: waking.map((s) => s.kind),
      },
      historyHours: hours,
    };
  }
}
