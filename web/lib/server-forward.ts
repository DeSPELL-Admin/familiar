import { serverUrl } from "./server-proxy.ts";

/** Request bodies the signature card sends are a few hundred bytes; anything larger is not one of them. */
const MAX_BODY = 4 * 1024;

/**
 * How long to wait for the server. A read of its own records is quick. Shrink to fit's preview and a raise transaction
 * read the chain (the vault, the pool, a gas estimate), and sending a signed move or checking a transaction can take
 * a while on a testnet.
 */
export function waitMs(method: "GET" | "POST", path: string): number {
  if (method === "POST") return 60_000;
  return /^\/signatures\/[^/?]+\/fit$/.test(path) || /^\/scorer\/raise(\?|$)/.test(path) ? 30_000 : 8000;
}

/**
 * Forwards one request to the Familiar server and passes its JSON and status through, like `proxyGet`; 502 with a
 * reason when the server is unreachable or does not answer in `waitMs`.
 */
export async function forward(method: "GET" | "POST", path: string, body?: string): Promise<Response> {
  if (body !== undefined && body.length > MAX_BODY) {
    return Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });
  }
  try {
    const res = await fetch(`${serverUrl()}${path}`, {
      method,
      cache: "no-store",
      signal: AbortSignal.timeout(waitMs(method, path)),
      ...(body !== undefined ? { body, headers: { "content-type": "application/json" } } : {}),
    });
    const text = await res.text();
    return new Response(text, { status: res.status, headers: { "content-type": "application/json; charset=utf-8" } });
  } catch {
    return Response.json(
      { error: "server_unreachable", reason: "the Familiar server did not answer" },
      { status: 502 },
    );
  }
}
