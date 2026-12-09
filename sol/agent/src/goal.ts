/**
 * The vault's goal against just holding (DES-965). The goal only makes the council more careful, as on the ETH
 * version: near the limit Nyx warns and the meeting keeps the figure as a fact; at the limit every on-chain move
 * (range move, rebalancing swap, staking) waits for the owner's signature instead of going alone, and no tier is
 * raised. Steps that only make the vault smaller (an unstake back to SOL) and the paper hedge go on. Crossing either
 * line wakes the council ("goal").
 *
 * The limit is the adapter's −3%: the chain keeps no goal, and the goal picked in the new-vault flow is not stored
 * yet (decided by t15z, DES-965).
 */
import { MeetingBusyError } from "./council.ts";
import type { MeetingRecord, WakeReason } from "./types.ts";

/** Share of the limit used at which Nyx warns and the council wakes. */
export const GOAL_WAKE_AT = 0.8;
/** How often the goal watch measures each vault. */
export const GOAL_CHECK_MS = 60_000;

export type GoalState = "ok" | "near" | "over";

export interface GoalStatus {
  /** Vault over just holding, minus 1: −0.008 = 0.8% behind. */
  vsHold: number;
  /** The limit, negative: −0.03 = 3% behind. */
  maxBehindHold: number;
  /** Loss as a share of the limit: max(0, −vsHold) / −maxBehindHold. 0.8 warns, 1 asks the owner first. */
  used: number;
  state: GoalState;
}

export function goalStatusOf(vsHold: number, maxBehindHold: number): GoalStatus | null {
  if (!Number.isFinite(vsHold) || !(maxBehindHold < 0)) return null;
  const used = Math.max(0, -vsHold) / -maxBehindHold;
  const state: GoalState = used >= 1 ? "over" : used >= GOAL_WAKE_AT ? "near" : "ok";
  return { vsHold, maxBehindHold, used, state };
}

/** "−3%" for −0.03, with a real minus sign as on the screen. */
export function formatLimit(maxBehindHold: number): string {
  return `−${Number((-maxBehindHold * 100).toFixed(2))}%`;
}

export function goalDetail(goal: GoalStatus): string {
  const behind = Math.max(0, -goal.vsHold) * 100;
  return `goal: ${behind.toFixed(2)}% behind holding, ${Math.round(goal.used * 100)}% of the ${formatLimit(goal.maxBehindHold)} limit`;
}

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
 * and again only after the loss has dropped back below. A figure it cannot read keeps what it had. After a restart
 * every vault starts at "ok", so one already past a line wakes once.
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
          // A running meeting reads the same figure and applies the same rule.
          if (error instanceof MeetingBusyError) this.#seen.set(vault, goal.state);
          else this.#o.log?.(`goal meeting for ${vault} failed: ${error instanceof Error ? error.message : error}`);
        }
      }
      return met;
    } finally {
      this.#checking = false;
    }
  }
}
