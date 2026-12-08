/**
 * The outside signals over sol/data's SignalWatcher (DES-970), and the watch loop that wakes the council on them.
 *
 * One watcher serves both: the loop calls `check()` every few minutes (the watcher samples CoinGecko, judges and keeps
 * the re-wake state), and a meeting reads the loop's latest reading while it is fresh, checking itself otherwise. A
 * meeting that checks itself consumes a wake (the council is meeting anyway, with the signal in front of it).
 */
import type { OutsideSignals as DataSignals, Sourced as DataSourced } from "@familiar/sol-data";
import { MeetingBusyError } from "./council.ts";
import type { Clock, OutsideSignals, SignalFeed, Sourced } from "./ports.ts";
import { envelope } from "./scoring.ts";
import type { MeetingRecord, WakeReason } from "./types.ts";

/** A reading older than this is checked again before a meeting uses it (main.ts keeps it at least two intervals). */
export const SIGNALS_FRESH_SEC = 10 * 60;

/** sol/data's reading in the agent's shape. */
export function outsideSignalsOf(answer: DataSourced<DataSignals>): Sourced<OutsideSignals> {
  const d = answer.data;
  return envelope(answer, {
    openInterestChange1h: d.openInterestChange1h,
    fundingHourly: d.fundingHourly,
    fundingAverage: d.fundingAverage,
    fundingVsAverage: d.fundingVsAverage,
    volatilityVsDay: d.volatility?.ratio ?? null,
    signals: d.signals.map((s) => ({
      kind: s.kind,
      on: s.on,
      value: s.value,
      threshold: s.threshold,
      text: s.text,
      waiting: s.waiting,
    })),
    risk: d.risk,
    wake: { on: d.wake.on, detail: d.wake.detail, details: [...d.wake.details] },
  });
}

export interface WatcherSignalsOptions {
  watcher: { check(): Promise<DataSourced<DataSignals>> };
  clock: Clock;
  freshSec?: number;
}

/** The SignalFeed over one SignalWatcher, with the latest reading kept for meetings. */
export class WatcherSignals implements SignalFeed {
  readonly #o: WatcherSignalsOptions;
  #latest: { atMs: number; reading: Sourced<OutsideSignals> } | null = null;
  #running: Promise<Sourced<OutsideSignals>> | null = null;

  constructor(options: WatcherSignalsOptions) {
    this.#o = options;
  }

  /** Samples and judges now. Two callers at once share one check, so a wake is decided once. */
  check(): Promise<Sourced<OutsideSignals>> {
    if (this.#running) return this.#running;
    this.#running = (async () => {
      try {
        const reading = outsideSignalsOf(await this.#o.watcher.check());
        this.#latest = { atMs: Date.parse(this.#o.clock.now()), reading };
        return reading;
      } finally {
        this.#running = null;
      }
    })();
    return this.#running;
  }

  /**
   * For a meeting: the latest reading while fresh, otherwise a new check (which may use up a wake; the council is
   * meeting on it anyway). With `view` (the API's unauthenticated read) it never checks once a reading exists, so a
   * page load cannot use up a wake the watch loop would have met on; its `fetchedAt` says how old it is.
   */
  async latest(options: { view?: boolean } = {}): Promise<Sourced<OutsideSignals>> {
    const fresh = (this.#o.freshSec ?? SIGNALS_FRESH_SEC) * 1000;
    if (this.#latest && (options.view || Date.parse(this.#o.clock.now()) - this.#latest.atMs <= fresh)) {
      return this.#latest.reading;
    }
    // The watch loop's first check starts at boot: a view waits for it rather than checking on its own.
    if (options.view && this.#running) return this.#running;
    return this.check();
  }
}

export interface SignalWatchOptions {
  feed: SignalFeed;
  /** The vaults to wake, read at each tick (the list can change). */
  vaults: () => readonly string[];
  meet: (vault: string, wake: { reason: WakeReason; detail: string; details: string[] }) => Promise<MeetingRecord>;
  everyMinutes: number;
  log?: (line: string) => void;
}

export interface TickResult {
  woke: boolean;
  /** Meetings held, by vault. */
  met: string[];
  /** Vaults skipped because a meeting was already running for them. */
  busy: string[];
  error: string | null;
}

/** Checks the outside signals on a timer and wakes every vault's council when one goes off. */
export class SignalWatch {
  readonly #o: SignalWatchOptions;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking = false;

  constructor(options: SignalWatchOptions) {
    this.#o = options;
  }

  start(): void {
    if (this.#timer || this.#o.everyMinutes <= 0) return;
    this.#timer = setInterval(() => void this.tick(), this.#o.everyMinutes * 60_000);
    this.#timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One check; a tick that finds the last one still running does nothing. */
  async tick(): Promise<TickResult> {
    const result: TickResult = { woke: false, met: [], busy: [], error: null };
    if (this.#ticking) return result;
    this.#ticking = true;
    try {
      const reading = await this.#o.feed.check();
      const wake = reading.data.wake;
      if (!wake.on || wake.detail === null) return result;
      result.woke = true;
      this.#o.log?.(`outside signal: ${wake.details.join("; ")}`);
      for (const vault of this.#o.vaults()) {
        try {
          await this.#o.meet(vault, { reason: "outside", detail: wake.detail, details: wake.details });
          result.met.push(vault);
        } catch (err) {
          if (err instanceof MeetingBusyError) {
            // The running meeting reads the same fresh signals.
            result.busy.push(vault);
          } else {
            this.#o.log?.(`outside-signal meeting for ${vault} failed: ${message(err)}`);
          }
        }
      }
      return result;
    } catch (err) {
      result.error = message(err);
      this.#o.log?.(`outside signals could not be checked: ${result.error}`);
      return result;
    } finally {
      this.#ticking = false;
    }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
