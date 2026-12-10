/**
 * The vault screen's chat with the council (DES-1016), on top of the agent's chat (lib/council-chat.ts): which turns
 * show, how often the chat is read again, the "@" the owner types, and what Kit says when a line could not be sent.
 * The chat is public: anyone who opens the vault reads it; only the vault's owner writes.
 */
import type { AskResult, ChatAgent, ChatTurn } from "./council-chat.ts";

/** Under the input: the chat is not private. */
export const PUBLIC_NOTE = "Questions and answers show on this vault’s page for anyone who opens it.";

/** How often the chat is read while a turn is running (a meeting the owner opened takes minutes). */
export const RUNNING_MS = 3000;

/** The quick questions above the input: each is sent as the line it says. */
export const QUICK_QUESTIONS: readonly string[] = [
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
      return "Only this vault’s owner can talk to the council. Nothing was sent; the next line asks Phantom to sign in again.";
    case 404:
      return "The agent doesn’t follow this vault yet, so the council can’t answer here.";
    case 409:
      return "I’m still on your last message. Ask again once I’ve answered it.";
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
