/**
 * The page's way to the sol/agent API, the same shape as the Ethereum web app's: the browser only calls this app's
 * `/api/agent/...`, and the Next server passes reads on to the agent at `SOL_AGENT_URL` (in Docker compose
 * `http://sol-agent:3431`; default the agent's local dev address). The agent itself is never exposed to the internet.
 *
 * Writes are the agent's two POSTs (open a meeting, answer a signature request). The Next server adds the agent's
 * admin token (`SOL_AGENT_ADMIN_TOKEN`, server env only) so the browser never sees it; without the token writes are
 * off (503). JSON only, at most 4 KiB, same origin only. The owner check (the vault owner's wallet signature) comes
 * with the screens that send these (DES-972): until then do not give the web the token on a public host, since anyone
 * could open a meeting and spend model credits.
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
 * /vaults[/<vault>[/meetings[/<id>]|/tiers|/record|/signals|/signatures]] and /signatures/<id>.
 */
export function agentReadPath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  const [head, id, sub, subId, ...rest] = segments;
  if (rest.length > 0) return null;
  const ok =
    (head === "health" && id === undefined) ||
    (head === "signatures" && id !== undefined && sub === undefined) ||
    (head === "vaults" &&
      (id === undefined ||
        sub === undefined ||
        sub === "meetings" ||
        (["tiers", "record", "signals", "signatures"].includes(sub) && subId === undefined)));
  return ok ? `/${segments.join("/")}` : null;
}

/** `/api/agent/<segments>` for a POST: /vaults/<vault>/meetings or /signatures/<id>; null for anything else. */
export function agentWritePath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  const [head, id, sub, ...rest] = segments;
  if (rest.length > 0 || id === undefined) return null;
  const ok = (head === "vaults" && sub === "meetings") || (head === "signatures" && sub === undefined);
  return ok ? `/${segments.join("/")}` : null;
}

const MAX_BODY = 4096;

export function adminToken(env: Record<string, string | undefined> = process.env): string | null {
  return env.SOL_AGENT_ADMIN_TOKEN?.trim() || null;
}

/** Same origin: the page's Origin header names this host. A request without one (curl, server) is not a page's. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * POSTs the page's JSON body to the agent at `path` with the admin token added here, and passes the answer through.
 * 403 from another origin, 415 for a non-JSON body, 413 over 4 KiB, 503 when writes are off (no token).
 */
export async function forwardWrite(
  path: string,
  req: Request,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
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
  const body = await req.text();
  if (new TextEncoder().encode(body).byteLength > MAX_BODY) {
    return Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });
  }
  return send(
    path,
    { method: "POST", body, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } },
    fetchImpl,
    60_000,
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
