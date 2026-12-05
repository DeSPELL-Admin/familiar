/**
 * The owner's chat with the council on the server (`POST /chat`, `GET /chat/:id`, DES-828), as the council screen reads
 * it. One line (or a lower the screen read from it) goes to the server; Kit's answer comes back as a turn, at once or,
 * while a meeting runs, by asking again with the turn's id. When the server has no council for this vault (off, the
 * vault not watched, the server down) the screen answers itself as before.
 */
import {
  AGENT_NAMES,
  type AgentName,
  CHAIN_KEYS,
  type ChainKey,
  isVaultGoal,
  type Tier,
  type VaultGoal,
} from "@familiar/shared";

/** A line may name the agent it is for (`to`, the group chat's "@"): that agent answers a question. */
export type ChatInput = { chain: ChainKey; vault: string } & ({ text: string; to?: AgentName } | { lowerTo: Tier });

/** The fields of a server turn the screen reads. */
export interface ChatTurnView {
  id: string;
  kind: "question" | "action" | "lower-tier" | "raise-tier" | "goal";
  status: "running" | "done" | "failed";
  reply: string | null;
  /** Who answered: the agent the line named for a question, Kit otherwise. */
  replyAgent: AgentName;
  tier: { from: Tier; to: Tier } | null;
  raise: { from: Tier; to: Tier } | null;
  /** goal: the goal the line asked for, applied from the card (DES-931), and the one it replaces. */
  goal: ChatGoal | null;
  meeting: { id: string; hcsRef: string | null } | null;
  error: string | null;
}

export interface ChatGoal {
  proposal: VaultGoal;
  previous: VaultGoal | null;
}

export type ChatAnswer =
  /** The server has no council for this vault: the screen answers itself. */
  | { kind: "off"; reason: string }
  /** What the agent says (Kit unless the line named another for a question), and a raise card when the line asked for one. */
  | {
      kind: "said";
      agent: AgentName;
      text: string;
      raise: { from: Tier; to: Tier } | null;
      /** A goal card to show (a goal line, DES-931). Absent when there is none. */
      goal?: ChatGoal;
    };

/** The longest line the server takes. */
export const MAX_CHAT_TEXT = 500;
/** The request header with the vault owner's session (`OWNER_SESSION_HEADER` in `owner-session.ts`, DES-826). */
export const CHAT_SESSION_HEADER = "x-familiar-session";
export const CHAT_TURN_ID = /^chat_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isTier = (x: unknown): x is Tier => x === 0 || x === 1 || x === 2 || x === 3;
const isAgent = (x: unknown): x is AgentName => typeof x === "string" && (AGENT_NAMES as readonly string[]).includes(x);
const KINDS = new Set(["question", "action", "lower-tier", "raise-tier", "goal"]);
const STATUSES = new Set(["running", "done", "failed"]);

function readGoal(x: unknown): ChatGoal | null {
  if (!isObj(x) || !isVaultGoal(x.proposal)) return null;
  if (x.previous !== null && !isVaultGoal(x.previous)) return null;
  return { proposal: x.proposal, previous: x.previous };
}

function readMove(x: unknown): { from: Tier; to: Tier } | null {
  return isObj(x) && isTier(x.from) && isTier(x.to) ? { from: x.from, to: x.to } : null;
}

/** True for a JSON media type (`application/json`, with or without parameters), as the server's chat route takes. */
export function isJsonType(contentType: string | null): boolean {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** The owner's session header as the web app passes it on: one base64url value the server can read, or null. */
export function chatSessionHeader(value: string | null): string | null {
  return value !== null && value.length <= 2048 && /^[A-Za-z0-9_-]+$/.test(value) ? value : null;
}

/**
 * The chat body the web app passes on, rebuilt from checked fields only: a chain the app knows, a vault address, and
 * either a line of 1 to 500 characters (with the agent it names, if any) or a tier to lower to. Null for anything else.
 */
export function chatBody(raw: unknown): ChatInput | null {
  if (!isObj(raw)) return null;
  const { chain, vault, text, lowerTo, to } = raw;
  if (typeof chain !== "string" || !(CHAIN_KEYS as readonly string[]).includes(chain)) return null;
  if (typeof vault !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(vault)) return null;
  const where = { chain: chain as ChainKey, vault };
  if ((text === undefined) === (lowerTo === undefined)) return null;
  if (lowerTo !== undefined) return isTier(lowerTo) && to === undefined ? { ...where, lowerTo } : null;
  const line = typeof text === "string" ? text.trim() : "";
  if (line.length < 1 || line.length > MAX_CHAT_TEXT) return null;
  if (to === undefined || to === null) return { ...where, text: line };
  return isAgent(to) ? { ...where, text: line, to } : null;
}

/** A server turn, or null when the body is not one. */
export function readChatTurn(body: unknown): ChatTurnView | null {
  if (!isObj(body) || typeof body.id !== "string" || !CHAT_TURN_ID.test(body.id)) return null;
  if (typeof body.kind !== "string" || !KINDS.has(body.kind)) return null;
  if (typeof body.status !== "string" || !STATUSES.has(body.status)) return null;
  const reply = isObj(body.reply) && typeof body.reply.text === "string" ? body.reply.text : null;
  const replyAgent = isObj(body.reply) && isAgent(body.reply.agent) ? body.reply.agent : "kit";
  const m = body.meeting;
  return {
    id: body.id,
    kind: body.kind as ChatTurnView["kind"],
    status: body.status as ChatTurnView["status"],
    reply,
    replyAgent,
    tier: readMove(body.tier),
    raise: readMove(body.raise),
    goal: readGoal(body.goal),
    meeting:
      isObj(m) && typeof m.id === "string"
        ? { id: m.id, hcsRef: typeof m.hcsRef === "string" ? m.hcsRef : null }
        : null,
    error: typeof body.error === "string" ? body.error : null,
  };
}

/** What the answering agent says for a finished turn. */
export function sayTurn(turn: ChatTurnView): ChatAnswer {
  if (turn.status === "failed") {
    return {
      kind: "said",
      agent: turn.replyAgent,
      text: `That didn’t go through: ${turn.error ?? "the council could not answer"}.`,
      raise: null,
    };
  }
  const fallback =
    turn.kind === "lower-tier" && turn.tier
      ? `Done. Tier ${turn.tier.from} → ${turn.tier.to}.`
      : turn.kind === "action" && turn.meeting
        ? "The council met. The decision is in the log."
        : "Done.";
  return {
    kind: "said",
    agent: turn.replyAgent,
    text: turn.reply ?? fallback,
    raise: turn.kind === "raise-tier" ? turn.raise : null,
    ...(turn.kind === "goal" && turn.goal ? { goal: turn.goal } : {}),
  };
}

const reasonOf = (body: unknown, status: number): string => {
  const b = isObj(body) ? body : {};
  if (typeof b.reason === "string") return b.reason;
  if (typeof b.error === "string") return b.error;
  return `server answered ${status}`;
};

/**
 * One answer from the chat routes: a finished turn, a running one (ask again by its id), a refusal Kit explains, or
 * "off" when this server has no council for the vault.
 */
export function readChatAnswer(status: number, body: unknown): ChatAnswer | { kind: "running"; id: string } {
  const turn = status === 200 || status === 202 ? readChatTurn(body) : null;
  if (turn) return turn.status === "running" ? { kind: "running", id: turn.id } : sayTurn(turn);
  if (status === 409 && isObj(body) && typeof body.turn === "string") {
    return {
      kind: "said",
      agent: "kit",
      text: "I’m still on your last message. Ask again once I’ve answered it.",
      raise: null,
    };
  }
  if (status === 429) {
    return {
      kind: "said",
      agent: "kit",
      text: "The council is busy with other vaults right now. Try again in a minute.",
      raise: null,
    };
  }
  if (status === 400 || status === 413) {
    return { kind: "said", agent: "kit", text: `I couldn’t take that line: ${reasonOf(body, status)}.`, raise: null };
  }
  // The server's owner check: no readable session (401), or one that does not hold for this vault (403). Nothing ran,
  // and the screen must not act on the line by itself either. The screen forgets the refused session
  // (`onSessionRefused`), so the next line asks MetaMask for a new one.
  if (status === 401 || status === 403) {
    return {
      kind: "said",
      agent: "kit",
      text: `Only this vault’s owner can talk to the council. Nothing was sent: ${reasonOf(body, status)}. The next try asks MetaMask for a new sign-in.`,
      raise: null,
    };
  }
  // 503 council off, 404 a vault the server does not watch, 409 a chain the council is off on, 502 no server.
  return { kind: "off", reason: reasonOf(body, status) };
}

export interface SendOptions {
  /** The vault owner's session header value (`encodeOwnerSession`); the server refuses a line without one (401). */
  session?: string;
  /** Called once when the server says the turn is still running (a meeting takes minutes). */
  onRunning?: () => void;
  /**
   * Called when the server refuses the owner's session on the line (401/403: its clock, or the vault changed hands).
   * The screen forgets the kept session there, so the next line signs a new one instead of sending the refused one
   * until it ends.
   */
  onSessionRefused?: () => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** How long to keep asking for a running turn before giving up. */
  maxWaitMs?: number;
  /** Stops the calls and the asking again (the screen left): the answer is then "off" and the screen drops it. */
  signal?: AbortSignal | undefined;
}

async function call(
  f: typeof fetch,
  signal: AbortSignal | undefined,
  url: string,
  init?: RequestInit,
): Promise<[number, unknown]> {
  try {
    const res = await f(url, { cache: "no-store", ...init, signal: signal ?? null });
    return [res.status, await res.json().catch(() => null)];
  } catch {
    return [502, { error: "server_unreachable", reason: "the Familiar server did not answer" }];
  }
}

/** Sends one line through the web app's chat routes and waits for Kit's answer. */
export async function sendChat(input: ChatInput, o: SendOptions = {}): Promise<ChatAnswer> {
  const f = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 2000;
  const maxWaitMs = o.maxWaitMs ?? 15 * 60_000;
  const stopped: ChatAnswer = { kind: "off", reason: "the screen stopped asking" };
  const [status, body] = await call(f, o.signal, "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...(o.session ? { [CHAT_SESSION_HEADER]: o.session } : {}) },
    body: JSON.stringify(input),
  });
  // Even when the screen has gone: the server said the kept session no longer holds.
  if (status === 401 || status === 403) o.onSessionRefused?.();
  if (o.signal?.aborted) return stopped;
  let answer = readChatAnswer(status, body);
  if (answer.kind !== "running") return answer;
  o.onRunning?.();
  const id = answer.id;
  for (let waited = 0; waited < maxWaitMs; waited += pollMs) {
    await sleep(pollMs);
    if (o.signal?.aborted) return stopped;
    const [s, b] = await call(f, o.signal, `/api/chat/${id}`);
    // A lost read (server restart, network) is asked again; a turn the server no longer has is reported.
    if (s === 404) break;
    if (s !== 200) continue;
    answer = readChatAnswer(s, b);
    if (answer.kind !== "running") return answer;
  }
  return {
    kind: "said",
    agent: "kit",
    text: "I lost track of that one. If it opened a meeting, the decision shows up here once it is in the log.",
    raise: null,
  };
}
