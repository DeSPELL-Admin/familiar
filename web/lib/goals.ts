import {
  CHAIN_KEYS,
  type ChainKey,
  type GoalRecord,
  type GoalRules,
  type GoalStatus,
  isVaultGoal,
  OWNER_SESSION_HEADER,
  type TickRange,
  type VaultGoal,
  widenRange,
} from "@familiar/shared";
import type { MeetingItem } from "./council-log.ts";
import { type Answer, call } from "./signatures.ts";

/**
 * The owner's goal for a vault (DES-932) as the page reads and sets it through `/api/goal`, which passes it on to the
 * server's `/goal` (`server/src/goals/routes.ts`). The goal card, the goal step, Change goal and the "vs. your goal"
 * card all go through here.
 */

/** What the server answered to a goal it set. */
export interface GoalApplied {
  record: GoalRecord;
  rules: GoalRules;
  /** Where the vault stands against the new goal, or null when it was not measured yet. */
  status: GoalStatus | null;
  /** `<topic>@<sequence>` on the HCS topic, or null (HCS writing off on the server, or the goal unchanged). */
  hcs: string | null;
  /** The vault had this goal already: nothing was written. */
  unchanged: boolean;
}

/** The vault's goal now, as the "vs. your goal" card reads it. */
export interface GoalView {
  record: GoalRecord | null;
  status: GoalStatus | null;
  rules: GoalRules;
  /** False while the server is still reading the goal log: it cannot set a goal yet. */
  ready: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const isDigits = (x: unknown) => isStr(x) && /^\d+$/.test(x);
const isNumOrNull = (x: unknown) => x === null || isNum(x);

export function isGoalRecord(x: unknown): x is GoalRecord {
  if (!isObj(x) || !isStr(x.chain) || !isStr(x.vault) || !isStr(x.at)) return false;
  if (!isVaultGoal(x.goal) || !(x.previous === null || isVaultGoal(x.previous))) return false;
  const b = x.baseline;
  return isObj(b) && isDigits(b.amount0) && isDigits(b.amount1) && isNum(b.price) && isStr(b.at);
}

export function isGoalStatus(x: unknown): x is GoalStatus {
  if (!isObj(x) || !isNum(x.vsHold) || !isNum(x.used) || !isStr(x.at)) return false;
  if (x.state !== "ok" && x.state !== "near" && x.state !== "over") return false;
  const e = x.endToken;
  if (e === null) return true;
  return (
    isObj(e) &&
    (e.token === "token0" || e.token === "token1") &&
    isStr(e.symbol) &&
    isNum(e.from) &&
    isNum(e.to) &&
    isNum(e.change)
  );
}

export function isGoalRules(x: unknown): x is GoalRules {
  return (
    isObj(x) &&
    isNum(x.thresholdMultiple) &&
    isNum(x.meetingGapMin) &&
    isNumOrNull(x.wakeAt) &&
    isNumOrNull(x.stopAt) &&
    (x.prefer === null || x.prefer === "token0" || x.prefer === "token1")
  );
}

export function readGoalApplied(x: unknown): GoalApplied | null {
  if (!isObj(x) || !isGoalRecord(x.record) || !isGoalRules(x.rules) || typeof x.unchanged !== "boolean") return null;
  if (!(x.status === null || x.status === undefined || isGoalStatus(x.status))) return null;
  if (!(x.hcs === null || isStr(x.hcs))) return null;
  return { record: x.record, rules: x.rules, status: x.status ?? null, hcs: x.hcs, unchanged: x.unchanged };
}

export function readGoalView(x: unknown): GoalView | null {
  if (!isObj(x) || !(x.record === null || isGoalRecord(x.record)) || !isGoalRules(x.rules)) return null;
  if (!(x.status === null || isGoalStatus(x.status)) || typeof x.ready !== "boolean") return null;
  return { record: x.record, status: x.status, rules: x.rules, ready: x.ready };
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The server path for a page's `GET /api/goal?chain&vault`, or null when either is not one the server reads. */
export function goalQuery(search: URLSearchParams): string | null {
  const chain = search.get("chain");
  const vault = search.get("vault");
  if (!chain || !(CHAIN_KEYS as readonly string[]).includes(chain) || !vault || !ADDRESS.test(vault)) return null;
  return `/goal?${new URLSearchParams({ chain, vault })}`;
}

export function readGoal(chain: ChainKey, vault: string): Promise<Answer<GoalView>> {
  return call(`/api/goal?${new URLSearchParams({ chain, vault })}`, readGoalView);
}

/** Sets the goal as the vault's owner (`session`: the owner's session header, `ownerSessionHeader`). */
export function applyGoal(
  chain: ChainKey,
  vault: string,
  goal: VaultGoal,
  session: string,
): Promise<Answer<GoalApplied>> {
  return call("/api/goal", readGoalApplied, { chain, vault, goal }, { [OWNER_SESSION_HEADER]: session });
}

/**
 * What the card says when the server did not set the goal. A 409 carries `reason` ("loosens", "empty") next to its
 * message, and `call` passes the reason on as the error when there is one.
 */
export function goalRefusalText(answer: { status: number; error: string }): string {
  const { status, error } = answer;
  if (status === 409 && (error === "loosens" || error.includes("tightened")))
    return "That loosens your goal — not available yet.";
  if (status === 409 && (error === "empty" || error.includes("holds nothing")))
    return "The vault holds nothing yet. Set a goal after the deposit.";
  if (status === 401 || status === 403) return `The server did not take your session (${error}). Try again to sign in.`;
  if (status === 503 && error.includes("still being read"))
    return "The goal log is still being read. Try again in a minute.";
  if (status === 0) return "The page could not reach the server. Nothing was set.";
  // A vault just opened: the server picks it up from the factory's log within a minute or so.
  if (status === 404) return "The server hasn’t picked up this vault yet. Try again in a minute.";
  return `Nothing was set: ${error}`;
}

/** "HCS #12" and the topic page on HashScan for a goal's `<topic>@<sequence>`; null for anything else. */
export function goalHcsLink(ref: string | null): { label: string; url: string } | null {
  const m = ref?.match(/^(\d+\.\d+\.\d+)@(\d+)$/);
  if (!m) return null;
  return { label: `HCS #${m[2]} · goal`, url: `https://hashscan.io/testnet/topic/${m[1]}` };
}

/**
 * The widen offer of the last meeting, when it held for the goal (`goal-loss`, from 80% of the loss limit): the range
 * it kept, ±10% on the same center. A full record carries it (`record.goal.widen`); a hold's one-message summary does
 * not, so it is worked out again from the kept range with the council's own `widenRange`. Null otherwise.
 */
export function goalWiden(
  last: MeetingItem | undefined,
  tickSpacing: number,
): { meetingId: string; from: TickRange; widen: TickRange } | null {
  if (!last) return null;
  if (last.kind === "full") {
    const r = last.logged.entry.record;
    if (r.decision.action !== "hold" || !r.decision.blocks.some((g) => g.id === "goal-loss")) return null;
    const widen = r.goal?.widen ?? widenRange(r.decision.from, tickSpacing);
    return widen ? { meetingId: r.id, from: r.decision.from, widen } : null;
  }
  const h = last.logged.entry.hold;
  if (!h.blocks.includes("goal-loss")) return null;
  const widen = widenRange(h.range, tickSpacing);
  return widen ? { meetingId: last.id, from: h.range, widen } : null;
}
