import type { NextRequest } from "next/server";
import { forward, forwardPost } from "../../../../lib/server-forward.ts";
import { signatureTarget } from "../../../../lib/signature-paths.ts";

/** The executor's signature requests (DES-829), passed to the server's `/signatures` routes (see `signatureTarget`). */
type Context = { params: Promise<{ path?: string[] }> };

async function handle(method: "GET" | "POST", request: NextRequest, context: Context): Promise<Response> {
  const { path = [] } = await context.params;
  const to = signatureTarget(method, path, request.nextUrl.searchParams);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  return method === "POST" ? forwardPost(to, request) : forward("GET", to);
}

export function GET(request: NextRequest, context: Context): Promise<Response> {
  return handle("GET", request, context);
}

export function POST(request: NextRequest, context: Context): Promise<Response> {
  return handle("POST", request, context);
}
