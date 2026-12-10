import { SESSION_HEADER } from "./owner-message.ts";
import { chatSession, clearSession, type SessionStore } from "./owner-session.ts";

/**
 * The vault's chat with the council (DES-1010, the agent's API as 965 set it): the owner's line goes in through
 * POST /vaults/<vault>/ask with the owner's chat session (lib/owner-session.ts, one Phantom signature for an hour), and
 * anyone reads the turns at GET /vaults/<vault>/chat[/<id>] (the chat is public). All through this site's proxy.
 */

export type ChatAgent = "lumen" | "nyx" | "kit";
export type ChatJob = "lp" | "rebalance" | "hedge" | "lst";
export type ChatKind = "question" | "lower" | "raise" | "move" | "goal";
export type ChatStatus = "running" | "answered" | "failed";

export interface ChatTurn {
  id: string;
  vault: string;
  askedAt: string;
  question: string;
  /** What the line was read as; the first deployed agent leaves it out, read as "question". */
  kind: ChatKind;
  /** Who answered. */
  agent: ChatAgent;
  /** Who the owner named (@kit), or null. */
  to: ChatAgent | null;
  status: ChatStatus;
  /** "" while running; a fixed line when it failed. */
  answer: string;
  /** The facts the answer cites, by name. */
  cites: string[];
  /** A question: the meeting it read. A move: the meeting it opened. */
  meetingId: string | null;
  model: string;
  lower?: { job: ChatJob; from: number; to: number; tx: string | null };
  raise?: { job: ChatJob; from: number; to: number; signatureId: string };
  goal?: { proposal: Record<string, unknown>; current: Record<string, unknown> };
  updatedAt?: string;
}

/** The owner's line: `text`, and at most one of the quick replies' fields. */
export interface AskBody {
  text: string;
  /** The agent named with @ (questions only); Kit without one. */
  to?: ChatAgent;
  /** The "Move it now" quick reply. */
  move?: true;
  /** Lowering a job's tier from the tier sheet. */
  lower?: { job: ChatJob; tier: 0 | 1 | 2 | 3 };
}

export const MAX_LINE = 500;
/** How often a running turn is read again. */
export const POLL_MS = 3000;
/** Reads in a row that find nothing (the agent down, the turn gone) before waiting stops. */
const MAX_MISSES = 5;

const AGENTS: readonly string[] = ["lumen", "nyx", "kit"];
const KINDS: readonly string[] = ["question", "lower", "raise", "move", "goal"];
const STATUSES: readonly string[] = ["running", "answered", "failed"];

/** A turn as the agent sent it, or null when it is not one. A missing `kind` reads "question", a missing `to` null. */
export function chatTurnOf(raw: unknown): ChatTurn | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const text = (v: unknown) => typeof v === "string";
  if (!text(t.id) || !text(t.vault) || !text(t.askedAt) || !text(t.question) || !text(t.answer) || !text(t.model)) {
    return null;
  }
  if (!AGENTS.includes(t.agent as string) || !STATUSES.includes(t.status as string)) return null;
  const kind = t.kind === undefined ? "question" : t.kind;
  const to = t.to === undefined ? null : t.to;
  if (!KINDS.includes(kind as string) || (to !== null && !AGENTS.includes(to as string))) return null;
  return {
    ...(t as unknown as ChatTurn),
    kind: kind as ChatKind,
    to: to as ChatAgent | null,
    cites: Array.isArray(t.cites) ? t.cites.filter((c): c is string => typeof c === "string") : [],
    meetingId: typeof t.meetingId === "string" ? t.meetingId : null,
  };
}

/** A line's length as the agent counts it: code points, after trimming. */
export function lineLength(text: string): number {
  return [...text.trim()].length;
}

export type AskResult =
  /** The turn: answered or failed, or running (a move: read it again with `chatTurn` every POLL_MS). */
  | { ok: true; turn: ChatTurn }
  | {
      ok: false;
      /** The HTTP status; 0 when nothing was sent (the owner did not sign, or the network failed). */
      status: number;
      error: string;
      /** 429: wait this long before the next line. */
      retryAfterSec?: number;
      /** 409: the turn already running for this vault, to read instead. */
      busyTurn?: string;
    };

async function json(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The web server's own refusal of the session (agent-proxy.ts forwardWrite), not a 401/403 from further on. */
function sessionRefused(res: Response, answer: Record<string, unknown>): boolean {
  return (res.status === 401 && answer.error === "sign_in") || (res.status === 403 && answer.error === "not_owner");
}

/**
 * Sends the owner's line to the council. Phantom signs a chat session first when there is none for this vault (or it
 * is about to end); a session the web server refuses (401 sign_in, 403 not_owner) is forgotten, and a kept one is
 * signed afresh once and the line sent again (the server's clock may have ended it early). Any other 401/403 (the
 * agent's, a proxy's) and a 503 owner_unavailable keep the session. A line that is empty or too long is not sent.
 */
export async function askCouncil(o: {
  vault: string;
  owner: string;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  body: AskBody;
  site?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  store?: SessionStore | null;
}): Promise<AskResult> {
  const length = lineLength(o.body.text);
  if (length < 1 || length > MAX_LINE) {
    return { ok: false, status: 400, error: `write 1 to ${MAX_LINE} characters` };
  }
  const fetchImpl = o.fetchImpl ?? fetch;
  const site = o.site ?? (typeof location === "undefined" ? "" : location.host);
  const body = JSON.stringify({ ...o.body, text: o.body.text.trim() });
  const session = {
    site,
    vault: o.vault,
    owner: o.owner,
    sign: o.signMessage,
    ...(o.now ? { now: o.now } : {}),
    ...(o.store !== undefined ? { store: o.store } : {}),
  };
  const post = async (): Promise<{ res: Response; answer: Record<string, unknown>; fresh: boolean } | AskResult> => {
    let header: string;
    let fresh: boolean;
    try {
      ({ header, fresh } = await chatSession(session));
    } catch {
      return { ok: false, status: 0, error: "not_signed" };
    }
    try {
      const res = await fetchImpl(`/api/agent/vaults/${encodeURIComponent(o.vault)}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", [SESSION_HEADER]: header },
        body,
      });
      return { res, answer: await json(res), fresh };
    } catch {
      return { ok: false, status: 0, error: "unreachable" };
    }
  };

  let sent = await post();
  if (!("res" in sent)) return sent;
  if (sessionRefused(sent.res, sent.answer)) {
    clearSession(o.vault, o.store);
    if (!sent.fresh) {
      sent = await post();
      if (!("res" in sent)) return sent;
      if (sessionRefused(sent.res, sent.answer)) clearSession(o.vault, o.store);
    }
  }
  const { res, answer } = sent;
  if (res.status === 200 || res.status === 202) {
    const turn = chatTurnOf(answer);
    return turn ? { ok: true, turn } : { ok: false, status: res.status, error: "not_a_turn" };
  }
  return {
    ok: false,
    status: res.status,
    error: typeof answer.error === "string" ? answer.error : `HTTP ${res.status}`,
    ...(typeof answer.retryAfterSec === "number" ? { retryAfterSec: answer.retryAfterSec } : {}),
    ...(typeof answer.turn === "string" ? { busyTurn: answer.turn } : {}),
  };
}

/** The vault's chat, oldest first (the agent keeps the last 50); null when it can't be read. */
export async function chatTurns(vault: string, fetchImpl: typeof fetch = fetch): Promise<ChatTurn[] | null> {
  try {
    const res = await fetchImpl(`/api/agent/vaults/${encodeURIComponent(vault)}/chat`, { cache: "no-store" });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return Array.isArray(body) ? body.map(chatTurnOf).filter((t): t is ChatTurn => t !== null) : null;
  } catch {
    return null;
  }
}

/** One turn; null when it is not there or can't be read. */
export async function chatTurn(vault: string, id: string, fetchImpl: typeof fetch = fetch): Promise<ChatTurn | null> {
  try {
    const res = await fetchImpl(`/api/agent/vaults/${encodeURIComponent(vault)}/chat/${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
    return res.ok ? chatTurnOf(await res.json()) : null;
  } catch {
    return null;
  }
}

/**
 * Reads a running turn every `intervalMs` until it has finished, calling `onUpdate` with each read; resolves with the
 * finished turn, null when `signal` stops it first (the page went away), or after MAX_MISSES reads in a row that found
 * nothing, the last turn read (still running) or null.
 */
export async function waitForTurn(
  vault: string,
  id: string,
  o: {
    signal?: AbortSignal;
    intervalMs?: number;
    onUpdate?(turn: ChatTurn): void;
    fetchImpl?: typeof fetch;
    sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  } = {},
): Promise<ChatTurn | null> {
  const sleep =
    o.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      }));
  let last: ChatTurn | null = null;
  let misses = 0;
  while (!o.signal?.aborted) {
    const turn = await chatTurn(vault, id, o.fetchImpl);
    if (o.signal?.aborted) return null;
    if (turn) {
      last = turn;
      misses = 0;
      o.onUpdate?.(turn);
      if (turn.status !== "running") return turn;
    } else if (++misses >= MAX_MISSES) {
      return last;
    }
    await sleep(o.intervalMs ?? POLL_MS, o.signal);
  }
  return null;
}
