import { CHAT_SESSION_HEADER, chatBody, chatSessionHeader, isJsonType } from "../../../lib/council-chat.ts";
import { serverUrl } from "../../../lib/server-proxy.ts";

/** A chat body is a line of up to 500 characters and the vault: anything larger is not one. */
const MAX_BODY = 4 * 1024;

const tooLarge = () => Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });

/** Reads the body, stopping as soon as it passes `MAX_BODY` bytes. Null when it is larger. */
async function readSmall(req: Request): Promise<string | null> {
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
 * The owner's chat line to the council on the server (`POST /chat`, DES-828). Only the checked fields are passed on,
 * with the owner's session header (`x-familiar-session`) when it is one base64url value. The server checks the session
 * (401 without one, 403 when it is not the vault owner's for this vault); this route does not. The server waits up to
 * 20 seconds for Kit's answer and then answers 202 with the running turn, so this waits a little longer than that.
 */
export async function POST(req: Request): Promise<Response> {
  // As on the server: a page on another site can only POST JSON here after a CORS preflight, which this app never
  // allows, so a plain form or text post from it stops here instead of reaching the council as JSON.
  if (!isJsonType(req.headers.get("content-type"))) {
    return Response.json({ error: "send the body as application/json" }, { status: 415 });
  }
  const text = await readSmall(req);
  if (text === null) return tooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return Response.json({ error: "the body is not JSON" }, { status: 400 });
  }
  const input = chatBody(raw);
  if (!input) {
    return Response.json(
      { error: "send chain, vault and text (1 to 500 characters) or lowerTo (0 to 3)" },
      { status: 400 },
    );
  }
  const session = chatSessionHeader(req.headers.get(CHAT_SESSION_HEADER));
  try {
    const res = await fetch(`${serverUrl()}/chat`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", ...(session ? { [CHAT_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(30_000),
    });
    return new Response(await res.text(), {
      status: res.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch {
    return Response.json(
      { error: "server_unreachable", reason: "the Familiar server did not answer" },
      { status: 502 },
    );
  }
}
