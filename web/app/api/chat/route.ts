import { serverUrl } from "../../../lib/server-proxy.ts";

/** A chat body is a line of up to 500 characters and the vault: anything larger is not one. */
const MAX_BODY = 4 * 1024;

/**
 * The owner's chat line to the council on the server (`POST /chat`, DES-828). The server waits up to 20 seconds for
 * Kit's answer and then answers 202 with the running turn, so this waits a little longer than that.
 */
export async function POST(req: Request): Promise<Response> {
  const body = await req.text();
  if (body.length > MAX_BODY) return Response.json({ error: "the body is larger than 4 KiB" }, { status: 413 });
  try {
    const res = await fetch(`${serverUrl()}/chat`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body,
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
