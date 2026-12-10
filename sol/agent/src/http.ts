/**
 * The agent's HTTP API, read by sol/web (port 3431).
 *
 *   GET  /health
 *   GET  /vaults                                 VaultSummary[]
 *   GET  /pools                                  PoolStats[] (mainnet pool cards, CoinGecko, 5 min cache)
 *   GET  /vaults/:vault                          VaultView
 *   GET  /vaults/:vault/meetings                 MeetingSummary[] (newest first)
 *   GET  /vaults/:vault/meetings/:id             MeetingRecord
 *   GET  /vaults/:vault/tiers                    { tiers, limits, history }
 *   GET  /vaults/:vault/record                   TrackRecord (scored results, tier changes, Memo log, ledger)
 *   GET  /vaults/:vault/signals                  SignalsView (503 before the first reading)
 *   GET  /vaults/:vault/signatures               SignatureRequest[]
 *   GET  /signatures/:id                         SignatureRequest
 *   POST /vaults/:vault/meetings                 { reason?, detail? } -> MeetingRecord       (admin token)
 *   POST /vaults/:vault/ask                      { text, move?, lower? } -> ChatTurn (admin token): a question's
 *                                                read-only answer, a tier or goal line's (200), or with move: true
 *                                                or a typed "Move now" a meeting, `running` (202)
 *   GET  /vaults/:vault/chat                     ChatTurn[] (oldest first, the last 50)
 *   GET  /vaults/:vault/chat/:id                 ChatTurn (ask again while it is `running`)
 *   POST /vaults/:vault/goal                     { maxBehindHold, move, end } -> VaultView["goal"] (admin token)
 *   POST /signatures/:id                         { status, signature? } -> SignatureRequest   (admin token)
 *   POST /signatures/:id/tx                      {} -> SignatureRequest with a fresh transaction (admin token)
 *
 * Writes need `Authorization: Bearer <SOL_AGENT_ADMIN_TOKEN>`: a meeting spends model credits and devnet fees, and the
 * web's server side holds the token. Without a token configured, writes are off (403).
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Agent } from "./app.ts";
import { ChatBusyError, ChatRateError, questionOf } from "./chat.ts";
import { MeetingBusyError } from "./council.ts";
import { ResolveError } from "./executor.ts";
import { NoReadingYetError } from "./signals.ts";
import { AGENTS, type AgentName, JOBS, type Job, type Tier, type WakeReason } from "./types.ts";

const MAX_BODY = 4096;
const WAKES: readonly WakeReason[] = [
  "near-edge",
  "out-of-range",
  "outside",
  "scheduled",
  "new-vault",
  "owner",
  "goal",
];

export interface HttpOptions {
  agent: Agent;
  adminToken: string | null;
}

export function createHttpServer(options: HttpOptions): Server {
  const startedAt = Date.now();
  return createServer((req, res) => {
    handle(options, req, res, startedAt).catch((error) => {
      if (!res.headersSent) send(res, 500, { error: "internal", message: error instanceof Error ? error.message : "" });
      else res.end();
    });
  });
}

async function handle(o: HttpOptions, req: IncomingMessage, res: ServerResponse, startedAt: number): Promise<void> {
  const [rawPath = "/"] = (req.url ?? "/").split("?", 1);
  const parts = rawPath.split("/").filter(Boolean).map(safeDecode);
  if (parts.some((p) => p === null)) return send(res, 400, { error: "bad path" });
  const [a, b, c, d] = parts as string[];
  const agent = o.agent;

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors());
    res.end();
    return;
  }

  if (req.method === "GET") {
    if (a === "health" && parts.length === 1) {
      return send(res, 200, {
        status: "ok",
        service: "familiar-sol-agent",
        vaults: agent.vaults.length,
        memoOnChain: agent.memo.onChain,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
    }
    if (a === "vaults" && parts.length === 1) return send(res, 200, await agent.vaultSummaries());
    if (a === "pools" && parts.length === 1) return send(res, 200, await agent.pools());
    if (a === "signatures" && b && parts.length === 2) {
      const request = agent.store.signature(b);
      return request ? send(res, 200, request) : send(res, 404, { error: "no such signature request" });
    }
    if (a === "vaults" && b) {
      if (!(await agent.knows(b))) return send(res, 404, { error: "no such vault" });
      if (parts.length === 2) return send(res, 200, await agent.vaultView(b));
      if (c === "meetings" && parts.length === 3) return send(res, 200, agent.meetings(b));
      if (c === "meetings" && d && parts.length === 4) {
        const meeting = agent.meeting(b, d);
        return meeting ? send(res, 200, meeting) : send(res, 404, { error: "no such meeting" });
      }
      if (c === "tiers" && parts.length === 3) return send(res, 200, await agent.tiers(b));
      if (c === "record" && parts.length === 3) return send(res, 200, await agent.record(b));
      if (c === "signals" && parts.length === 3) {
        try {
          return send(res, 200, await agent.signals(b));
        } catch (error) {
          if (error instanceof NoReadingYetError)
            return send(res, 503, { error: "no reading yet", message: error.message });
          throw error;
        }
      }
      if (c === "signatures" && parts.length === 3) return send(res, 200, agent.store.signaturesOf(b));
      if (c === "chat" && parts.length === 3) return send(res, 200, agent.chat.turns(b));
      if (c === "chat" && d && parts.length === 4) {
        const turn = agent.chat.turn(b, d);
        return turn ? send(res, 200, turn) : send(res, 404, { error: "no such turn" });
      }
    }
    return send(res, 404, { error: "not found" });
  }

  if (req.method === "POST") {
    if (!authorized(o.adminToken, req.headers.authorization)) {
      return send(res, o.adminToken ? 401 : 403, { error: o.adminToken ? "unauthorized" : "writes are off" });
    }
    const body = await readJson(req);
    if (body === undefined) return send(res, 400, { error: "body must be a JSON object under 4 KB" });
    if (a === "vaults" && b && c === "meetings" && parts.length === 3) {
      if (!(await agent.knows(b))) return send(res, 404, { error: "no such vault" });
      const reason = body.reason ?? "owner";
      if (typeof reason !== "string" || !WAKES.includes(reason as WakeReason)) {
        return send(res, 400, { error: `reason must be one of ${WAKES.join(", ")}` });
      }
      const detail = typeof body.detail === "string" ? body.detail.slice(0, 120) : "The owner asked";
      try {
        return send(res, 200, await agent.council.meet(b, { reason: reason as WakeReason, detail }));
      } catch (error) {
        if (error instanceof MeetingBusyError) return send(res, 409, { error: error.message });
        throw error;
      }
    }
    if (a === "vaults" && b && c === "goal" && parts.length === 3) {
      // The owner's goal (DES-1000): the web's proxy passes only a write the vault's owner signed.
      if (!(await agent.knows(b))) return send(res, 404, { error: "no such vault" });
      const saved = await agent.setGoal(b, body);
      if (!saved.goal) return send(res, 400, { error: saved.error });
      return send(res, 200, saved.goal);
    }
    if (a === "vaults" && b && c === "ask" && parts.length === 3) {
      // The owner's chat line (DES-1010): the web's proxy passes only the vault's owner (their chat session). A
      // question is read-only; a move, a lower, a raise request or a goal proposal is not (DES-1011, DES-1012).
      if (!(await agent.knows(b))) return send(res, 404, { error: "no such vault" });
      const question = questionOf(body);
      if (!question.text) return send(res, 400, { error: question.error });
      if (body.move !== undefined && typeof body.move !== "boolean") {
        return send(res, 400, { error: "move must be true or false when sent" });
      }
      const lower = lowerOf(body.lower);
      if (lower === "bad") return send(res, 400, { error: "lower must be { job, tier } with a job and a tier 0 to 3" });
      if (lower && body.move === true) return send(res, 400, { error: "send move or lower, not both" });
      if (body.to !== undefined && !AGENTS.includes(body.to as AgentName)) {
        return send(res, 400, { error: "to must be lumen, nyx or kit" });
      }
      try {
        const turn = await agent.chat.ask(b, question.text, {
          move: body.move === true,
          ...(lower ? { lower } : {}),
          ...(body.to !== undefined ? { to: body.to as AgentName } : {}),
        });
        return send(res, turn.status === "running" ? 202 : 200, turn);
      } catch (error) {
        if (error instanceof ChatBusyError) {
          return send(res, 409, { error: error.message, ...(error.turn ? { turn: error.turn } : {}) });
        }
        if (error instanceof ChatRateError) {
          return send(res, 429, { error: error.message, retryAfterSec: error.retryAfterSec });
        }
        throw error;
      }
    }
    if (a === "signatures" && b && c === "tx" && parts.length === 3) {
      // The owner's transaction runs out about a minute after it is built: the sign screen asks for a fresh one.
      try {
        const request = await agent.executor.refreshTransaction(b);
        agent.changed();
        return send(res, 200, request);
      } catch (error) {
        if (error instanceof ResolveError) return send(res, error.status, { error: error.message });
        throw error;
      }
    }
    if (a === "signatures" && b && parts.length === 2) {
      const status = body.status;
      // Trimmed, and empty means none: a padded copy of a used signature must not pass the reuse check.
      const signature =
        typeof body.signature === "string" && body.signature.trim() !== "" ? body.signature.trim() : null;
      if (status !== "signed" && status !== "rejected") return send(res, 400, { error: "status: signed or rejected" });
      try {
        const answer = status === "signed" ? { status: "signed" as const, signature } : { status: "rejected" as const };
        const request = await agent.executor.resolve(b, answer);
        agent.changed();
        return send(res, 200, request);
      } catch (error) {
        if (error instanceof ResolveError) return send(res, error.status, { error: error.message });
        throw error;
      }
    }
    return send(res, 404, { error: "not found" });
  }

  return send(res, 405, { error: "method not allowed" });
}

function authorized(token: string | null, header: string | undefined): boolean {
  if (!token || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function safeDecode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

function cors(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...cors() });
  res.end(JSON.stringify(body));
}

/** The tier sheet's lower, `{ job, tier }`; undefined when not sent. */
function lowerOf(value: unknown): { job: Job; tier: Tier } | undefined | "bad" {
  if (value === undefined) return undefined;
  const v = value as { job?: unknown; tier?: unknown } | null;
  if (v === null || typeof v !== "object") return "bad";
  if (!JOBS.includes(v.job as Job) || ![0, 1, 2, 3].includes(v.tier as number)) return "bad";
  return { job: v.job as Job, tier: v.tier as Tier };
}
