import { isJsonType } from "./council-chat.ts";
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

/** Reads a request body, stopping as soon as it passes `MAX_BODY` bytes. Null when it is larger. */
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

/**
 * Forwards a POST from the page (a signature, a reject, a shrunk move, a raise's hash). JSON only, as on `/api/chat`: a
 * page on another site can send a plain form or text here without a CORS preflight, so that stops with 415 instead of
 * reaching the server as JSON. At most 4 KiB, read without holding a larger body.
 */
export async function forwardPost(path: string, req: Request): Promise<Response> {
  if (!isJsonType(req.headers.get("content-type"))) {
    return Response.json({ error: "send the body as application/json" }, { status: 415 });
  }
  const body = await readSmall(req);
  if (body === null) return Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });
  return forward("POST", path, body);
}

/**
 * Forwards one request to the Familiar server and passes its JSON and status through, like `proxyGet`; 502 with a
 * reason when the server is unreachable or does not answer in `waitMs`. A POST body comes through `forwardPost`.
 */
export async function forward(method: "GET" | "POST", path: string, body?: string): Promise<Response> {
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
