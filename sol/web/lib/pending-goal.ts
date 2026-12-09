import { type Goal, LOSS_LIMITS, MOVE_STYLES } from "./goal.ts";

/**
 * The goal picked on /new for a vault, kept in this browser until the agent has it (DES-1000). Saving starts as soon
 * as the vault is made, but the owner may open the vault or close the tab first: the vault screen then offers to save
 * it from here while the agent still reports its default.
 */
const STORAGE_NAME = "familiar.sol.pending-goals.v1";

type Store = Pick<Storage, "getItem" | "setItem">;

function browserStore(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // storage blocked for this site
  }
}

const isIndex = (n: unknown, length: number): n is number =>
  Number.isInteger(n) && (n as number) >= 0 && (n as number) < length;

/** Every kept goal by vault address; entries that aren't a goal are dropped. */
export function parsePendingGoals(raw: string | null): Record<string, Goal> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: Record<string, Goal> = {};
    for (const [vault, g] of Object.entries(parsed as Record<string, unknown>)) {
      const goal = g as Partial<Goal> | null;
      if (
        goal &&
        isIndex(goal.loss, LOSS_LIMITS.length) &&
        isIndex(goal.move, MOVE_STYLES.length) &&
        isIndex(goal.end, 3)
      )
        out[vault] = { loss: goal.loss, move: goal.move, end: goal.end };
    }
    return out;
  } catch {
    return {};
  }
}

export function pendingGoal(vault: string, store: Store | null = browserStore()): Goal | null {
  return parsePendingGoals(store?.getItem(STORAGE_NAME) ?? null)[vault] ?? null;
}

/** Keeps `goal` for `vault`, or forgets it (null) once the agent has it. */
export function setPendingGoal(vault: string, goal: Goal | null, store: Store | null = browserStore()): void {
  if (!store) return;
  const all = parsePendingGoals(store.getItem(STORAGE_NAME));
  if (goal) all[vault] = goal;
  else delete all[vault];
  try {
    store.setItem(STORAGE_NAME, JSON.stringify(all));
  } catch {
    // storage full or blocked: the save on /new still runs, only the later offer is lost
  }
}
