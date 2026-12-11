/**
 * The vault's goal against just holding (DES-965). The goal only makes the council more careful, as on the ETH
 * version: near the limit Nyx warns and the meeting keeps the figure as a fact; at the limit every on-chain move
 * (range move, rebalancing swap, staking) waits for the owner's signature instead of going alone, and no tier is
 * raised. Steps that only make the vault smaller (an unstake back to SOL) and the paper hedge go on. Crossing either
 * line wakes the council ("goal").
 *
 * The limit is the owner's: the chain keeps no goal, so the goal picked in the new-vault flow is saved with the agent
 * (`OwnerGoals`, DES-1000). A vault with none keeps the adapter's −3%.
 */
import type { PreparedTx, ProgramAction, SimulationResult, VaultProgram, VaultState } from "./ports.ts";
import { GOAL_ENDS, GOAL_LIMITS, GOAL_MOVES, type OwnerGoal } from "./types.ts";

/** Share of the limit used at which Nyx warns and the council wakes. */
export const GOAL_WAKE_AT = 0.8;
export type GoalState = "ok" | "near" | "over";

/** The goal now, or why it is not known (`why` is null when there is a status). */
export type GoalReading = { status: GoalStatus; why: null } | { status: null; why: string };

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

// ------------------------------------------------------------------------------------------------ the owner's goal

/**
 * The owner's goal from a request body, or why it is not one. Only the new-vault flow's choices pass: a loss limit of
 * −1%, −3% or −5% and the named move and end choices.
 */
export function parseOwnerGoal(
  body: Record<string, unknown>,
  setAt: string,
): { goal: OwnerGoal; error: null } | { goal: null; error: string } {
  const limit = GOAL_LIMITS.find((l) => l === body.maxBehindHold);
  if (limit === undefined) return { goal: null, error: `maxBehindHold must be one of ${GOAL_LIMITS.join(", ")}` };
  const move = GOAL_MOVES.find((m) => m === body.move);
  if (move === undefined) return { goal: null, error: `move must be one of ${GOAL_MOVES.join(", ")}` };
  const end = GOAL_ENDS.find((e) => e === body.end);
  if (end === undefined) return { goal: null, error: `end must be one of ${GOAL_ENDS.join(", ")}` };
  return { goal: { maxBehindHold: limit, move, end, setAt }, error: null };
}

/**
 * The vault program with the owner's saved goal in place of the adapter's fixed −3%: every read (the council's, the
 * goal watch's, the page's) sees the owner's limit. A vault the owner set no goal for reads as the adapter gives it.
 */
export class OwnerGoals implements VaultProgram {
  readonly #inner: VaultProgram;
  readonly #goals: ReadonlyMap<string, OwnerGoal>;

  constructor(inner: VaultProgram, goals: ReadonlyMap<string, OwnerGoal>) {
    this.#inner = inner;
    this.#goals = goals;
  }

  async read(vault: string, options?: { view?: boolean }): Promise<VaultState> {
    const state = await this.#inner.read(vault, options);
    const goal = this.#goals.get(vault);
    return goal ? { ...state, goal: { ...state.goal, maxBehindHold: goal.maxBehindHold } } : state;
  }

  list(): Promise<string[]> {
    return this.#inner.list();
  }

  prepare(
    vault: string,
    action: ProgramAction,
    signer: "agent" | "owner",
    reference: Parameters<VaultProgram["prepare"]>[3],
  ): Promise<PreparedTx> {
    return this.#inner.prepare(vault, action, signer, reference);
  }

  simulate(tx: PreparedTx): Promise<SimulationResult> {
    return this.#inner.simulate(tx);
  }

  send(tx: PreparedTx): Promise<{ signature: string }> {
    return this.#inner.send(tx);
  }

  confirmOwnerTx(...args: Parameters<VaultProgram["confirmOwnerTx"]>): ReturnType<VaultProgram["confirmOwnerTx"]> {
    return this.#inner.confirmOwnerTx(...args);
  }

  blockTime(signature: string): Promise<string | null> {
    return this.#inner.blockTime(signature);
  }
}
