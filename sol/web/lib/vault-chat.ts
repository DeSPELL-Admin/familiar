/**
 * The vault screen's chat with the council (DES-1016), on top of the agent's chat (lib/council-chat.ts): which turns
 * show and in what order, how often the chat is read again, and what Kit says when a line could not be sent.
 * The chat is public: anyone who opens the vault reads it; only the vault's owner writes.
 */
import { type AskResult, type ChatAgent, type ChatJob, type ChatTurn, lineLength, MAX_LINE } from "./council-chat.ts";

/** Under the input: the chat is not private. */
export const PUBLIC_NOTE = "Questions and answers show on this vault’s page for anyone who opens it.";

/** How often the chat is read while a turn is running (a meeting the owner opened takes minutes). */
export const RUNNING_MS = 3000;

/** The quick reply that asks the council to meet now and decide a move (DES-1011): sent with `move: true`. */
export const MOVE_NOW = "Move it now";

/** The names a line can start with; a Map, so "@constructor" or any other key an object carries names nobody. */
const NAMED: ReadonlyMap<string, ChatAgent> = new Map([
  ["lumen", "lumen"],
  ["nyx", "nyx"],
  ["kit", "kit"],
]);

/**
 * Who a line is for (DES-1013): "@Nyx why…" (any case, a comma or colon after the name allowed) goes to Nyx as `to`,
 * without the name, so the agent reads the rest as it would any line. Any other line goes to the council (Kit answers).
 */
export function addressOf(line: string): { to: ChatAgent | null; text: string } {
  const m = /^\s*@([a-zA-Z]+)(?:[\s,:]+([\s\S]*))?$/.exec(line);
  const to = m ? NAMED.get((m[1] ?? "").toLowerCase()) : undefined;
  return to ? { to, text: (m?.[2] ?? "").trim() } : { to: null, text: line.trim() };
}

/** A line sent as a move (`move: true`), which opens a meeting now: the "Move it now" reply, or those words typed. */
export function opensMeeting(line: string): boolean {
  return line.trim() === MOVE_NOW;
}

/** The quick replies above the input: each is sent as the line it says, "Move it now" as a meeting the owner opens. */
export const QUICK_QUESTIONS: readonly string[] = [
  MOVE_NOW,
  "Why this range?",
  "Is the hedge worth it?",
  "When does the hedge move?",
  "Why stake idle SOL?",
  "How are we doing today?",
];

const DONE = (t: ChatTurn) => t.status !== "running";
const stamp = (t: ChatTurn) => Date.parse(t.updatedAt ?? t.askedAt) || 0;

/**
 * The turns to show, oldest first: the chat as last read, with the turns this screen sent since. A turn known both
 * ways shows the one further along (finished over running, then the later update), so a read that started before the
 * answer came does not take the answer away.
 */
export function mergeTurns(read: readonly ChatTurn[], mine: readonly ChatTurn[]): ChatTurn[] {
  const byId = new Map<string, ChatTurn>();
  for (const t of [...read, ...mine]) {
    const had = byId.get(t.id);
    if (!had || (DONE(t) && !DONE(had)) || (DONE(t) === DONE(had) && stamp(t) > stamp(had))) byId.set(t.id, t);
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt));
}

/** The chat is read again every RUNNING_MS while a turn runs, at the screen's own pace otherwise. */
export function chatRefreshMs(turns: readonly ChatTurn[], every: number): number {
  return turns.some((t) => t.status === "running") ? Math.min(RUNNING_MS, every) : every;
}

/** The agent's answer to a line that went through, or the line Kit says about one that didn't. */
export function askProblemText(r: Extract<AskResult, { ok: false }>): string {
  switch (r.status) {
    case 0:
      return r.error === "not_signed"
        ? "Nothing was sent: Phantom didn’t sign the chat session."
        : "Nothing was sent: this page couldn’t reach the council. Try again in a moment.";
    case 400:
      return `I couldn’t take that line: ${r.error}.`;
    case 401:
    case 403:
      // This site forgot the chat session only for its own refusals (sign_in, not_owner): then the next line signs again.
      return r.error === "sign_in" || r.error === "not_owner"
        ? "Only this vault’s owner can talk to the council. Nothing was sent; the next line asks Phantom to sign in again."
        : `Only this vault’s owner can talk to the council. Nothing was sent (${r.error}).`;
    case 404:
      return "The agent doesn’t follow this vault yet, so the council can’t answer here.";
    case 409:
      // The agent says "a meeting for … is already running" when the council sits in a meeting of its own (no turn
      // id); any other 409 is the owner's last line, still being answered (with its turn id or, from another tab, not).
      return /meeting for .* is already running/.test(r.error)
        ? "The council is in a meeting right now. Ask again once it’s done."
        : "I’m still on your last message. Ask again once I’ve answered it.";
    case 503:
      return "Nothing was sent: this site couldn’t check who owns the vault just now. Try again in a moment.";
    case 429:
      return `That’s a lot of questions at once. Try again in ${waitText(r.retryAfterSec)}.`;
    default:
      return `The council couldn’t answer just now (${r.error}). Try again in a moment.`;
  }
}

function waitText(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec) || sec <= 0) return "a minute";
  if (sec < 90) return `${Math.ceil(sec)} s`;
  return `${Math.ceil(sec / 60)} min`;
}

/** What Kit says when a turn that was running can no longer be read (the agent restarted, or it left the last 50). */
export const LOST_TEXT = "I lost track of that one. If it opened a meeting, its decision shows with the meetings.";

/** Why the chat box keeps a line instead of sending it, or null when it can go. */
export function lineProblem(line: string): string | null {
  const n = lineLength(line);
  return n > MAX_LINE ? `The council takes up to ${MAX_LINE} characters; this line has ${n}.` : null;
}

/**
 * A line that did not reach the council, shown after the last turn the screen knew when it was sent (`after`, a turn
 * id, or null before any): its place does not depend on this browser's clock against the agent's.
 */
export interface MissedLine {
  key: number;
  after: string | null;
  question: string;
  text: string;
  /** A turn this screen let go of (LOST_TEXT): the line goes once the chat shows that turn again. */
  turn: string | null;
}

/** The chat's rows in order: the turns oldest first, each followed by the lines that failed right after it. */
export function chatRows(
  turns: readonly ChatTurn[],
  missed: readonly MissedLine[],
): ({ turn: ChatTurn; missed: null } | { turn: null; missed: MissedLine })[] {
  const ids = new Set(turns.map((t) => t.id));
  const shown = missed.filter((m) => m.turn === null || !ids.has(m.turn));
  const after = (id: string | null) =>
    shown.filter((m) => (id === null ? m.after === null || !ids.has(m.after) : m.after === id));
  return [
    ...after(null).map((m) => ({ turn: null, missed: m })),
    ...turns.flatMap((t) => [{ turn: t, missed: null }, ...after(t.id).map((m) => ({ turn: null, missed: m }))]),
  ];
}

/**
 * Turns that can change the vault (anything but a question) this screen saw running and now sees ended, not yet read
 * for: the screen reads its cards and meetings again once for each, whoever sent the line and however it was read.
 */
export function endedTurns(
  turns: readonly ChatTurn[],
  seenRunning: ReadonlySet<string>,
  done: ReadonlySet<string>,
): string[] {
  return turns.flatMap((t) =>
    t.kind !== "question" && t.status !== "running" && seenRunning.has(t.id) && !done.has(t.id) ? [t.id] : [],
  );
}

/** Where a signature request stands on the vault screen: its card is up, it was answered, or it isn't read yet. */
export type RequestState = "waiting" | "gone";

/**
 * Each signature request the screen has read, waiting (pending, or held on screen while the owner signs) or gone
 * (signed, turned down, expired or replaced). A request missing here isn't read yet: a raise asked a moment ago.
 */
export function requestStates(
  read: readonly { id: string; status: string }[],
  held: Iterable<string>,
): Map<string, RequestState> {
  const states = new Map<string, RequestState>(read.map((r) => [r.id, r.status === "pending" ? "waiting" : "gone"]));
  for (const id of held) states.set(id, "waiting");
  return states;
}

/* ── Tiers and the goal from the chat (DES-1012 web) ── */

/** A job as the owner's line names it: the words the agent reads ("Lower the LP tier to 1"). */
export const JOB_WORD: Readonly<Record<ChatJob, string>> = {
  lp: "LP",
  rebalance: "Rebalance",
  hedge: "Hedge",
  lst: "LST",
};

export type ChatTier = 0 | 1 | 2 | 3;

/**
 * The line the tier sheet sends for one job: a lower goes with `lower` (the agent sends it with its own key at once), a
 * raise as words the agent reads as one (it puts a signature card up for the owner). Null when the tier stays.
 */
export function tierAsk(
  job: ChatJob,
  from: ChatTier,
  to: ChatTier,
): { text: string; lower?: { job: ChatJob; tier: ChatTier } } | null {
  if (to === from) return null;
  const text = `${to < from ? "Lower" : "Raise"} the ${JOB_WORD[job]} tier to ${to}`;
  return to < from ? { text, lower: { job, tier: to } } : { text };
}

/** A goal as the agent proposes and saves it (POST /vaults/<vault>/goal). */
export interface GoalChoice {
  maxBehindHold: -0.01 | -0.03 | -0.05;
  move: "normal" | "calm";
  end: "any" | "base" | "usd";
}

const LIMITS = [-0.01, -0.03, -0.05] as const;
const MOVES = ["normal", "calm"] as const;
const ENDS = ["any", "base", "usd"] as const;

/** A goal from the agent's turn (`goal.proposal`, `goal.current`), or null when it isn't one the agent saves. */
export function goalChoiceOf(x: unknown): GoalChoice | null {
  if (typeof x !== "object" || x === null) return null;
  const g = x as Record<string, unknown>;
  const limit = LIMITS.find((l) => l === g.maxBehindHold);
  const move = MOVES.find((m) => m === g.move);
  const end = ENDS.find((e) => e === g.end);
  return limit !== undefined && move && end ? { maxBehindHold: limit, move, end } : null;
}

/**
 * How long a goal card waits on Phantom's message signature, and then on the agent's answer. The web's owner check
 * turns down a signature over two minutes old anyway; after either wait the card frees Apply again.
 */
export const GOAL_SIGN_MS = 120_000;
export const GOAL_POST_MS = 30_000;

/** `p`, or a rejection with `TimedOut` after `ms` (what `p` does later is ignored). */
export class TimedOut extends Error {}
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TimedOut(`no answer in ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** The agent's goal when the owner never chose one (sol/agent route.ts DEFAULT_GOAL). */
export const DEFAULT_GOAL: GoalChoice = { maxBehindHold: -0.03, move: "normal", end: "any" };

/**
 * The vault's goal now, from the vault read (`goal` is `{maxBehindHold, vsHold, source, chosen}`): the owner's choice in
 * `chosen`, or the agent's default when there is none. Null when the read has no goal.
 */
export function vaultGoalOf(goal: unknown): GoalChoice | null {
  if (typeof goal !== "object" || goal === null) return null;
  const chosen = (goal as { chosen?: unknown }).chosen;
  return chosen == null ? DEFAULT_GOAL : goalChoiceOf(chosen);
}

/**
 * What Apply on a goal card saves: the picks the card changed (its proposal against the goal it was proposed from),
 * on top of the goal now, so an older card never undoes a later one. A chat proposal only tightens or names an end
 * token, and so does this: the limit and the pace never come out looser than now.
 */
export function goalToApply(proposal: GoalChoice, from: GoalChoice, now: GoalChoice): GoalChoice {
  return {
    maxBehindHold:
      proposal.maxBehindHold === from.maxBehindHold
        ? now.maxBehindHold
        : (Math.max(now.maxBehindHold, proposal.maxBehindHold) as GoalChoice["maxBehindHold"]),
    move: proposal.move !== from.move && proposal.move === "calm" ? "calm" : now.move,
    end: proposal.end === from.end ? now.end : proposal.end,
  };
}

export function sameGoal(a: GoalChoice, b: GoalChoice): boolean {
  return a.maxBehindHold === b.maxBehindHold && a.move === b.move && a.end === b.end;
}

/** The goal card's rows: each pick now and as proposed, in the words of the new vault's goal step. */
export function goalRows(
  proposal: GoalChoice,
  current: GoalChoice,
  base: string,
): { label: string; now: string; next: string }[] {
  const limit = (g: GoalChoice) => `−${Math.round(Math.abs(g.maxBehindHold) * 100)}% vs. just holding`;
  const move = (g: GoalChoice) => (g.move === "calm" ? "Calm: fewer, wider moves" : "Normal: move when it pays");
  const end = (g: GoalChoice) => (g.end === "base" ? `Stack ${base}` : g.end === "usd" ? "Keep dollars" : "Don’t mind");
  return [
    { label: "Limit", now: limit(current), next: limit(proposal) },
    { label: "Pace", now: move(current), next: move(proposal) },
    { label: "End with", now: end(current), next: end(proposal) },
  ];
}
