import type { NextRequest } from "next/server";
import { forward, forwardPost, ownerSessionOf } from "../../../../lib/server-forward.ts";
import { signatureTarget } from "../../../../lib/signature-paths.ts";

/**
 * The executor's signature requests (DES-829), passed to the server's `/signatures` routes (see `signatureTarget`).
 * The owner's session header goes on with them: the server needs it to reject a request or shrink it to fit (DES-861).
 */
type Context = { params: Promise<{ path?: string[] }> };

async function handle(method: "GET" | "POST", request: NextRequest, context: Context): Promise<Response> {
  const { path = [] } = await context.params;
  const to = signatureTarget(method, path, request.nextUrl.searchParams);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  const session = ownerSessionOf(request);
  return method === "POST" ? forwardPost(to, request, session) : forward("GET", to, undefined, session);
}

export function GET(request: NextRequest, context: Context): Promise<Response> {
  return handle("GET", request, context);
}

export function POST(request: NextRequest, context: Context): Promise<Response> {
  return handle("POST", request, context);
}
