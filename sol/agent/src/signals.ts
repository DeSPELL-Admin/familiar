/**
 * The outside signals over sol/data's SignalWatcher (DES-970), and the watch loop that wakes the council on them.
 *
 * One watcher serves both: the loop calls `check()` every few minutes (the watcher samples CoinGecko, judges and keeps
 * the re-wake state), and a meeting reads the loop's latest reading while it is fresh, checking itself otherwise. A
 * wake decided by a meeting's own check is handed to the loop, which meets every vault on it at its next tick, so one
 * vault's meeting never uses up a wake for the others. The API's view never checks.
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

/** The vault page asked for the signals before any reading exists (the watch loop's first check has not answered). */
export class NoReadingYetError extends Error {
  constructor() {
    super("no outside-signal reading yet");
    this.name = "NoReadingYetError";
  }
}

export interface MissedWake {
  detail: string;
  details: string[];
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
  /** The check in flight, and whether the watch loop is waiting on it (then the loop meets on its wake). */
  #running: { promise: Promise<Sourced<OutsideSignals>>; loop: boolean } | null = null;
  #missed: MissedWake | null = null;

  constructor(options: WatcherSignalsOptions) {
    this.#o = options;
  }

  /** The watch loop's check: samples and judges now. Callers at once share one check, so a wake is decided once. */
  check(): Promise<Sourced<OutsideSignals>> {
    return this.#check(true);
  }

  /**
   * One check for everyone waiting. A wake it decides is kept for the loop (`takeMissedWake`) unless the loop is
   * among the waiters, which meets on it itself; that is settled when the check ends, before any waiter resumes.
   */
  #check(byLoop: boolean): Promise<Sourced<OutsideSignals>> {
    if (this.#running) {
      if (byLoop) this.#running.loop = true;
      return this.#running.promise;
    }
    const running = { promise: null as unknown as Promise<Sourced<OutsideSignals>>, loop: byLoop };
    running.promise = (async () => {
      try {
        const reading = outsideSignalsOf(await this.#o.watcher.check());
        this.#latest = { atMs: Date.parse(this.#o.clock.now()), reading };
        const wake = reading.data.wake;
        if (!running.loop && wake.on && wake.detail !== null) {
          const details = [...new Set([...(this.#missed?.details ?? []), ...wake.details])];
          this.#missed = { detail: this.#missed?.detail ?? wake.detail, details };
        }
        return reading;
      } finally {
        this.#running = null;
      }
    })();
    this.#running = running;
    return running.promise;
  }

  /**
   * For a meeting: the latest reading while fresh, otherwise a new check; a wake that check decides is kept for the
   * loop (`takeMissedWake`). With `view` (the API's unauthenticated read) it never checks: the latest reading however
   * old (its `fetchedAt` says), the check in flight, or NoReadingYetError, so a page load cannot use up a wake.
   */
  async latest(options: { view?: boolean } = {}): Promise<Sourced<OutsideSignals>> {
    const fresh = (this.#o.freshSec ?? SIGNALS_FRESH_SEC) * 1000;
    if (this.#latest && (options.view || Date.parse(this.#o.clock.now()) - this.#latest.atMs <= fresh)) {
      return this.#latest.reading;
    }
    if (options.view) {
      if (this.#running) return this.#running.promise;
      throw new NoReadingYetError();
    }
    return this.#check(false);
  }

  /** A wake a meeting's own check decided, for the loop to meet every vault on; cleared once taken. */
  takeMissedWake(): MissedWake | null {
    const missed = this.#missed;
    this.#missed = null;
    return missed;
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

  /**
   * One check; a tick that finds the last one still running does nothing, and so does one with no vault to wake (the
   * check would use up a wake no meeting is held on, as at boot before the chain's vault list is read).
   */
  async tick(): Promise<TickResult> {
    const result: TickResult = { woke: false, met: [], busy: [], error: null };
    if (this.#ticking || this.#o.vaults().length === 0) return result;
    this.#ticking = true;
    try {
      const reading = await this.#o.feed.check();
      const now = reading.data.wake;
      const missed = this.#o.feed.takeMissedWake?.() ?? null;
      const detail = now.on && now.detail !== null ? now.detail : missed?.detail;
      if (detail === undefined || detail === null) return result;
      const details = [...new Set([...(now.on ? now.details : []), ...(missed?.details ?? [])])];
      result.woke = true;
      this.#o.log?.(`outside signal: ${details.join("; ")}`);
      for (const vault of this.#o.vaults()) {
        try {
          await this.#o.meet(vault, { reason: "outside", detail, details });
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
