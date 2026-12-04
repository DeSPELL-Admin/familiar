/**
 * The owner's chat over HTTP (DES-828), for the council screen (DES-830):
 *
 *   POST /chat       body {"chain","vault","text"}: one chat line (1 to 500 characters), or {"chain","vault","lowerTo"}:
 *                    the tier sheet's lower (0 to 3). Answers the turn (`ChatTurn`): 200 once it is done or failed,
 *                    202 while it still runs (a meeting the line opens takes minutes with Claude); then
 *                    GET /chat/:id until its status is not "running". 409 while the vault's last turn runs (the body
 *                    names it in `turn`), 404 for a vault the server does not watch, 429 when too many run at once,
 *                    415 for a body not sent as application/json.
 *   GET  /chat/:id   one turn (`chat_<uuid>`)
 *
 * Who is asking is not checked, as on the signature routes: anyone who can reach the server can chat for any watched
 * vault, and so lower its tier or open a meeting (model calls, and a move within the vault's own limits). Turn ids
 * are not listed anywhere, so only the sender reads a turn back. A POST must say `content-type: application/json`
 * (415 otherwise), so a page on another site cannot send one from the owner's browser without a CORS preflight.
 *
 * The line reaches a model only as quoted data: `routeMessage` (no model) picks the kind, a question is one
 * structured answer with no tools, a lower uses the tier parsed from the line, and a meeting's agents choose among
 * candidates the tools computed, with failed checks binding.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { CHAIN_KEYS, type ChainKey, type Hex, isTier } from "@familiar/shared";
import { getAddress, isAddress } from "viem";
import { errorText } from "../executor/executor.ts";
import { CHAT_TURN_ID, type ChatInput, ChatRefused, type ChatTurn } from "./chat-turns.ts";

export interface ChatView {
  send(input: ChatInput): Promise<ChatTurn>;
  turn(id: string): ChatTurn | null;
}

/** The longest chat line taken. */
export const MAX_CHAT_TEXT = 500;
const MAX_BODY = 4 * 1024;

class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, message: string, more: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = { error: message, ...more };
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // A page on another site can only POST here with a JSON type after a CORS preflight, which this server never allows.
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "send the body as application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "the body is larger than 4 KiB");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError(400, "the body is not an object");
  return body as Record<string, unknown>;
}

/** The body as a chat input, or 400 with what is wrong. */
export function chatInput(body: Record<string, unknown>): ChatInput {
  const { chain, vault, text, lowerTo } = body;
  if (typeof chain !== "string" || !(CHAIN_KEYS as readonly string[]).includes(chain)) {
    throw new HttpError(400, `chain must be one of ${CHAIN_KEYS.join(", ")}`);
  }
  if (typeof vault !== "string" || !isAddress(vault, { strict: false }))
    throw new HttpError(400, "vault is not an address");
  const where = { chain: chain as ChainKey, vault: getAddress(vault) as Hex };
  if ((text === undefined) === (lowerTo === undefined)) throw new HttpError(400, "send text or lowerTo, one of them");
  if (lowerTo !== undefined) {
    if (!isTier(lowerTo)) throw new HttpError(400, "lowerTo must be a tier: 0, 1, 2 or 3");
    return { ...where, lowerTo };
  }
  const line = typeof text === "string" ? text.trim() : "";
  if (line === "" || line.length > MAX_CHAT_TEXT) {
    throw new HttpError(400, `text must be a chat line of 1 to ${MAX_CHAT_TEXT} characters`);
  }
  return { ...where, text: line };
}

async function route(view: ChatView, req: IncomingMessage, res: ServerResponse, id: string | undefined) {
  const method = req.method ?? "GET";
  if (id === undefined && method === "POST") {
    const input = chatInput(await readJson(req));
    let turn: ChatTurn;
    try {
      turn = await view.send(input);
    } catch (error) {
      if (error instanceof ChatRefused) {
        throw new HttpError(error.status, error.message, error.turn ? { turn: error.turn } : {});
      }
      throw error;
    }
    send(res, turn.status === "running" ? 202 : 200, turn);
    return;
  }
  if (id !== undefined && method === "GET") {
    const turn = CHAT_TURN_ID.test(id) ? view.turn(id) : null;
    if (!turn) throw new HttpError(404, `no chat turn ${id.slice(0, 60)}`);
    send(res, 200, turn);
    return;
  }
  throw new HttpError(404, "not_found");
}

/** Handles /chat and /chat/:id. Returns false for any other path; 503 with the reason when the council is off. */
export function handleChatRoute(
  view: ChatView | null,
  offReason: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): boolean {
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "chat" || parts.length > 2) return false;
  if (!view) {
    send(res, 503, { error: "council_off", reason: offReason });
    return true;
  }
  route(view, req, res, parts[1]).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof HttpError) send(res, error.status, error.body);
    else send(res, 502, { error: errorText(error) });
  });
  return true;
}
