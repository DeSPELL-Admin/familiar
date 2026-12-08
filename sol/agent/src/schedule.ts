/**
 * Regular meetings (SOL_AGENT_MEETING_EVERY_MINUTES, default 60): every vault meets at least that often, signal or no
 * signal, so the vault page always has a recent meeting. A vault that met for another reason (an outside signal, the
 * owner) since then is not met again until the interval has passed from that meeting; a vault with no meeting yet
 * meets at the first check ("new-vault"). The last meeting comes from the store, so with the state file a restart
 * does not bring every vault's meeting forward.
 */
import { MeetingBusyError } from "./council.ts";
import type { MeetingRecord, WakeReason } from "./types.ts";

/** How often the schedule looks for vaults that are due. */
export const SCHEDULE_CHECK_MS = 60_000;

export interface MeetingScheduleOptions {
  everyMinutes: number;
  /** The vaults to meet, read at each check (the list can change). */
  vaults: () => readonly string[];
  /** When the vault last met, or null. */
  lastMeetingAt: (vault: string) => string | null;
  meet: (vault: string, wake: { reason: WakeReason; detail: string }) => Promise<MeetingRecord>;
  now: () => string;
  log?: (line: string) => void;
}

export interface ScheduleResult {
  met: string[];
  busy: string[];
  failed: string[];
}

export class MeetingSchedule {
  readonly #o: MeetingScheduleOptions;
  #timer: ReturnType<typeof setInterval> | null = null;
  #checking = false;
  /** A meeting that threw records nothing: the vault is tried again after the interval, not at every check. */
  readonly #failedAt = new Map<string, number>();

  constructor(options: MeetingScheduleOptions) {
    this.#o = options;
  }

  start(): void {
    if (this.#timer || this.#o.everyMinutes <= 0) return;
    this.#timer = setInterval(() => void this.check(), SCHEDULE_CHECK_MS);
    this.#timer.unref();
    void this.check();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Meets each vault that is due, one after another. A check that finds the last one still running does nothing. */
  async check(): Promise<ScheduleResult> {
    const result: ScheduleResult = { met: [], busy: [], failed: [] };
    if (this.#checking || this.#o.everyMinutes <= 0) return result;
    this.#checking = true;
    try {
      for (const vault of this.#o.vaults()) {
        const every = this.#o.everyMinutes * 60_000;
        const last = this.#o.lastMeetingAt(vault);
        const dueMs = Math.max(
          last === null ? Number.NEGATIVE_INFINITY : Date.parse(last) + every,
          (this.#failedAt.get(vault) ?? Number.NEGATIVE_INFINITY) + every,
        );
        const now = Date.parse(this.#o.now());
        if (now < dueMs) continue;
        const wake =
          last === null
            ? { reason: "new-vault" as const, detail: "First meeting for this vault" }
            : { reason: "scheduled" as const, detail: `Regular meeting, every ${this.#o.everyMinutes} min` };
        try {
          await this.#o.meet(vault, wake);
          this.#failedAt.delete(vault);
          result.met.push(vault);
        } catch (error) {
          if (error instanceof MeetingBusyError) {
            result.busy.push(vault);
          } else {
            result.failed.push(vault);
            this.#failedAt.set(vault, now);
            this.#o.log?.(
              `${wake.reason} meeting for ${vault} failed: ${error instanceof Error ? error.message : error}`,
            );
          }
        }
      }
      return result;
    } finally {
      this.#checking = false;
    }
  }
}
