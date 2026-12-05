import type { NextRequest } from "next/server";
import { moveTarget } from "../../../../lib/move-paths.ts";
import { forward, forwardPost, ownerSessionOf } from "../../../../lib/server-forward.ts";

/**
 * The owner's own range ("Adjust the range"), passed to the server's `/moves` routes (see `moveTarget`) with the
 * owner's session header: the server plans or moves a vault only for its owner.
 */
type Context = { params: Promise<{ path?: string[] }> };

async function handle(method: "GET" | "POST", request: NextRequest, context: Context): Promise<Response> {
  const { path = [] } = await context.params;
  const to = moveTarget(method, path, request.nextUrl.searchParams);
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
