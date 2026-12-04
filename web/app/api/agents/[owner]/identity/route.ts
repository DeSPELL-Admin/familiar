import { CHAIN_KEYS } from "@familiar/shared";
import { isJsonType } from "../../../../../lib/council-chat.ts";
import { OWNER_SESSION_HEADER } from "../../../../../lib/owner-session.ts";
import { readSmall } from "../../../../../lib/read-body.ts";
import { serverUrl } from "../../../../../lib/server-proxy.ts";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** base64url of a small JSON object; anything longer or with other characters is not a session. */
const SESSION = /^[A-Za-z0-9_-]{1,2048}$/;
const MAX_BODY = 1024;

/**
 * Registers the owner's agent wallet in the chain's ERC-8004 registry (`POST /agents/:owner/identity`, DES-826). The
 * server checks the owner's session header (EIP-712, one per vault) and that the owner has a vault; only the chain and
 * that header are passed on.
 */
export async function POST(req: Request, ctx: { params: Promise<{ owner: string }> }): Promise<Response> {
  const { owner } = await ctx.params;
  if (!ADDRESS.test(owner)) return Response.json({ error: "the owner is not an address" }, { status: 400 });
  if (!isJsonType(req.headers.get("content-type"))) {
    return Response.json({ error: "send the body as application/json" }, { status: 415 });
  }
  const session = req.headers.get(OWNER_SESSION_HEADER) ?? "";
  if (!SESSION.test(session)) return Response.json({ error: "missing or malformed owner session" }, { status: 401 });
  const text = await readSmall(req, MAX_BODY);
  if (text === null) return Response.json({ error: "the body is larger than 1 KiB" }, { status: 413 });
  let raw: unknown;
  try {
    raw = text.trim() ? JSON.parse(text) : {};
  } catch {
    return Response.json({ error: "the body is not JSON" }, { status: 400 });
  }
  // As on the server: the body is an object (empty for every chain), not null, a list or a bare value.
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Response.json({ error: "send the body as a JSON object" }, { status: 400 });
  }
  const chain = (raw as { chain?: unknown }).chain;
  if (chain !== undefined && !(typeof chain === "string" && (CHAIN_KEYS as readonly string[]).includes(chain))) {
    return Response.json({ error: `chain must be one of ${CHAIN_KEYS.join(", ")}` }, { status: 400 });
  }
  try {
    const res = await fetch(`${serverUrl()}/agents/${owner}/identity`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", [OWNER_SESSION_HEADER]: session },
      body: JSON.stringify(chain === undefined ? {} : { chain }),
      // Registration waits for the transaction's receipt (up to two minutes on the server).
      signal: AbortSignal.timeout(150_000),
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
