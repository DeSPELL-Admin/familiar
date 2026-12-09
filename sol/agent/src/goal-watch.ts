/** The goal watch: a vault crossing 80% of its limit against just holding, or the limit, meets at once. */
import { MeetingBusyError } from "./council.ts";
import { type GoalState, type GoalStatus, goalDetail } from "./goal.ts";
import type { MeetingRecord, WakeReason } from "./types.ts";

/** How often the goal watch measures each vault. */
export const GOAL_CHECK_MS = 60_000;

const RANK: Record<GoalState, number> = { ok: 0, near: 1, over: 2 };

export interface GoalWatchOptions {
  vaults: () => readonly string[];
  /** The vault's goal now; null when not known (no second point yet, a flow it cannot value, a failed read). */
  status: (vault: string) => Promise<GoalStatus | null>;
  meet: (vault: string, wake: { reason: WakeReason; detail: string }) => Promise<MeetingRecord>;
  log?: (line: string) => void;
}

/**
 * Wakes a vault's council when its goal turns near (80% of the limit) or over (the limit): once on each crossing,
 * and again only after the loss has dropped back below. A figure it cannot read keeps what it had; a crossing whose
 * meeting failed or found one running is tried again at the next check. After a restart every vault starts at "ok",
 * so one already past a line wakes once.
 */
export class GoalWatch {
  readonly #o: GoalWatchOptions;
  readonly #seen = new Map<string, GoalState>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #checking = false;

  constructor(options: GoalWatchOptions) {
    this.#o = options;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.check(), GOAL_CHECK_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One pass over the vaults; returns the vaults it met. A pass that finds the last one running does nothing. */
  async check(): Promise<string[]> {
    const met: string[] = [];
    if (this.#checking) return met;
    this.#checking = true;
    try {
      for (const vault of this.#o.vaults()) {
        let goal: GoalStatus | null;
        try {
          goal = await this.#o.status(vault);
        } catch (error) {
          this.#o.log?.(`goal of ${vault} could not be read: ${error instanceof Error ? error.message : error}`);
          continue;
        }
        if (!goal) continue;
        const seen = this.#seen.get(vault) ?? "ok";
        if (RANK[goal.state] <= RANK[seen]) {
          this.#seen.set(vault, goal.state);
          continue;
        }
        try {
          await this.#o.meet(vault, { reason: "goal", detail: goalDetail(goal) });
          met.push(vault);
          this.#seen.set(vault, goal.state);
        } catch (error) {
          // A running meeting read its figure when it began, maybe before the crossing: the next check tries again.
          if (!(error instanceof MeetingBusyError)) {
            this.#o.log?.(`goal meeting for ${vault} failed: ${error instanceof Error ? error.message : error}`);
          }
        }
      }
      return met;
    } finally {
      this.#checking = false;
    }
  }
}
