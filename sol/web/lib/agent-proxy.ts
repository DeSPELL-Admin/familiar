/**
 * The page's way to the sol/agent API, the same shape as the Ethereum web app's: the browser only calls this app's
 * `/api/agent/...`, and the Next server passes reads on to the agent at `SOL_AGENT_URL` (in Docker compose
 * `http://sol-agent:3431`; default the agent's local dev address). The agent itself is never exposed to the internet.
 *
 * Writes are the agent's POSTs (open a meeting, save the goal, answer a signature request, a chat line). The Next
 * server adds the agent's admin token (`SOL_AGENT_ADMIN_TOKEN`, server env only) so the browser never sees it. Each
 * write must first pass an owner check: the caller proves it is the vault's owner (a wallet signature, DES-972; the
 * chat session for a chat line, DES-1015). Until that check exists every write is refused (501), whatever the env
 * holds, so a token on the web server alone never opens writes to the site.
 * The same-origin test is only a CSRF guard, not authentication. JSON only, at most 4 KiB; no token = writes off (503).
 */

export const DEFAULT_AGENT_URL = "http://127.0.0.1:3431";
const WAIT_MS = 8000;

export function agentUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.SOL_AGENT_URL?.trim() || DEFAULT_AGENT_URL).replace(/\/+$/, "");
}

/** One path segment as the agent names them (a route word, a base58 vault address, a meeting or request id). */
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The agent path for `/api/agent/<segments>`, or null when it is not one of the agent's reads: /health,
 * /pools, /vaults[/<vault>[/meetings[/<id>]|/chat[/<id>]|/tiers|/record|/signals|/signatures]] and /signatures/<id>.
 * The chat is public: anyone who can open the vault's screen reads its questions and answers.
 */
export function agentReadPath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  const [head, id, sub, subId, ...rest] = segments;
  if (rest.length > 0) return null;
  const ok =
    (head === "health" && id === undefined) ||
    (head === "pools" && id === undefined) ||
    (head === "signatures" && id !== undefined && sub === undefined) ||
    (head === "vaults" &&
      (id === undefined ||
        sub === undefined ||
        sub === "meetings" ||
        sub === "chat" ||
        (["tiers", "record", "signals", "signatures"].includes(sub) && subId === undefined)));
  return ok ? `/${segments.join("/")}` : null;
}

/**
 * `/api/agent/<segments>` for a POST: /vaults/<vault>/meetings, /vaults/<vault>/goal, /vaults/<vault>/ask (a chat line)
 * or /signatures/<id>; null otherwise.
 */
export function agentWritePath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  const [head, id, sub, ...rest] = segments;
  if (rest.length > 0 || id === undefined) return null;
  const ok =
    (head === "vaults" && (sub === "meetings" || sub === "goal" || sub === "ask")) ||
    (head === "signatures" && sub === undefined);
  return ok ? `/${segments.join("/")}` : null;
}

/**
 * `/api/agent/signatures/<id>/tx` for a POST: the agent rebuilds that request's transaction with a fresh blockhash
 * (the one it built runs out after about a minute). Not owner-checked: it changes nothing the owner decides, and the
 * transaction it returns is the one anybody can already read at GET /signatures/<id>; a wallet check here would add a
 * third Phantom prompt to every signature. Bounded instead: same origin, body `{}`, one rebuild per request per
 * REFRESH_GAP_MS (each one reads the chain). The agent key spends on a rebuild only when a move's lookup table must be
 * made or extended, at most once per vault per change in its account list (DES-965): repeating the POST adds nothing.
 */
export function agentRefreshPath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  const [head, id, sub, ...rest] = segments;
  return head === "signatures" && id !== undefined && sub === "tx" && rest.length === 0 ? `/signatures/${id}/tx` : null;
}

const MAX_BODY = 4096;
export const REFRESH_GAP_MS = 3_000;
/** A meeting with Claude makes several model calls in a row and may write a Memo: give it minutes, not seconds. */
const MEETING_WAIT_MS = 300_000;
const WRITE_WAIT_MS = 60_000;

/** Reads a request body, stopping as soon as it passes `MAX_BODY` bytes (never holding a larger one). Null if larger. */
export async function readSmall(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export function adminToken(env: Record<string, string | undefined> = process.env): string | null {
  return env.SOL_AGENT_ADMIN_TOKEN?.trim() || null;
}

/**
 * Same origin: the page's Origin header names this host (a CSRF guard; anyone can send any Origin from curl). The Host
 * header only: Caddy passes the original one through, and X-Forwarded-Host is not trusted.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Decides whether this caller may write to the vault behind `path` (POST /vaults/<vault>/meetings, or the vault of
 * /signatures/<id>). `body` is the request body as sent. True only for the vault's owner; "unsigned" when the caller
 * has not signed in at all (no chat session: 401, so the page signs one), false when it is refused (403),
 * "unavailable" when the agent could not say who owns the vault (503, nothing is refused or forgotten).
 */
export type OwnerCheck = (req: Request, path: string, body: string) => Promise<boolean | "unsigned" | "unavailable">;

/** The owner check until DES-972 brings one: nobody is the owner yet, so every write is refused. */
export const OWNER_CHECK_MISSING: OwnerCheck = async () => false;
let ownerCheckInUse: OwnerCheck | null = null;

/** Puts the owner check in place (DES-972 calls this with the wallet-signature check). */
export function useOwnerCheck(check: OwnerCheck): void {
  ownerCheckInUse = check;
}

/**
 * POSTs the page's JSON body to the agent at `path` with the admin token added here, and passes the answer through.
 * 403 from another origin or a caller who is not the vault's owner, 401 from a caller with no chat session, 415 for a
 * non-JSON body, 413 over 4 KiB, 501 while there is no owner check, 503 when writes are off (no token) and 503
 * owner_unavailable when the agent could not say who owns the vault.
 */
export async function forwardWrite(
  path: string,
  req: Request,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  ownerCheck: OwnerCheck | null = ownerCheckInUse,
): Promise<Response> {
  if (!sameOrigin(req)) return Response.json({ error: "forbidden" }, { status: 403 });
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) {
    return Response.json({ error: "send the body as application/json" }, { status: 415 });
  }
  const token = adminToken(env);
  if (!token)
    return Response.json(
      { error: "writes_off", reason: "no SOL_AGENT_ADMIN_TOKEN on the web server" },
      { status: 503 },
    );
  const body = await readSmall(req);
  if (body === null) return Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });
  if (ownerCheck === null) {
    return Response.json(
      { error: "owner_check_missing", reason: "writes wait for the owner's wallet check (DES-972)" },
      { status: 501 },
    );
  }
  const verdict = await ownerCheck(req, path, body);
  if (verdict === "unsigned") {
    return Response.json({ error: "sign_in", reason: "sign a chat session as the vault's owner" }, { status: 401 });
  }
  if (verdict === "unavailable") {
    return Response.json(
      { error: "owner_unavailable", reason: "could not read the vault's owner, try again" },
      { status: 503 },
    );
  }
  if (!verdict) return Response.json({ error: "not_owner" }, { status: 403 });
  return send(
    path,
    { method: "POST", body, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } },
    fetchImpl,
    path.endsWith("/meetings") ? MEETING_WAIT_MS : WRITE_WAIT_MS,
    agentUrl(env),
  );
}

/** When each request's transaction was last rebuilt through this server (pruned as it grows). */
const lastRefresh = new Map<string, number>();

/**
 * POSTs `{}` to the agent's /signatures/<id>/tx with the admin token. 403 from another origin, 415 for a non-JSON
 * body, 400 for any body but `{}`,
 * 429 when the same request was rebuilt less than REFRESH_GAP_MS ago, 503 when writes are off (no token).
 */
export async function forwardRefresh(
  path: string,
  req: Request,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
  seen: Map<string, number> = lastRefresh,
): Promise<Response> {
  if (!sameOrigin(req)) return Response.json({ error: "forbidden" }, { status: 403 });
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) {
    return Response.json({ error: "send the body as application/json" }, { status: 415 });
  }
  const token = adminToken(env);
  if (!token)
    return Response.json(
      { error: "writes_off", reason: "no SOL_AGENT_ADMIN_TOKEN on the web server" },
      { status: 503 },
    );
  const body = await readSmall(req);
  if (body === null || !/^\s*(\{\s*\})?\s*$/.test(body)) {
    return Response.json({ error: "send an empty JSON object" }, { status: 400 });
  }
  const last = seen.get(path);
  if (last !== undefined && now - last < REFRESH_GAP_MS) {
    return Response.json({ error: "too_soon", reason: "a fresh transaction was built a moment ago" }, { status: 429 });
  }
  if (seen.size > 1000) for (const [k, t] of seen) if (now - t >= REFRESH_GAP_MS) seen.delete(k);
  seen.set(path, now);
  return send(
    path,
    { method: "POST", body: "{}", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } },
    fetchImpl,
    WRITE_WAIT_MS,
    agentUrl(env),
  );
}

/** GETs `path` from the agent and passes its JSON and status through; 502 when it is unreachable or slow. */
export function forwardRead(path: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  return send(path, { method: "GET" }, fetchImpl, WAIT_MS, agentUrl());
}

async function send(
  path: string,
  init: { method: "GET" | "POST"; body?: string; headers?: Record<string, string> },
  fetchImpl: typeof fetch,
  waitMs: number,
  base: string,
): Promise<Response> {
  try {
    const res = await fetchImpl(`${base}${path}`, {
      method: init.method,
      cache: "no-store",
      headers: { accept: "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(waitMs),
    });
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
    });
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "the agent did not answer in time"
        : "the agent is unreachable";
    return Response.json({ error: "agent_unavailable", reason }, { status: 502 });
  }
}
