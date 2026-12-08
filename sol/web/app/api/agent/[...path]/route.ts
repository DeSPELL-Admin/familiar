import type { NextRequest } from "next/server";
import { agentReadPath, agentWritePath, forwardRead, forwardWrite } from "../../../../lib/agent-proxy.ts";

/** The page's way to the sol/agent API (see lib/agent-proxy.ts): its reads, and its two writes with the admin token. */
export async function GET(_request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  const to = agentReadPath(path);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  return forwardRead(to);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  const to = agentWritePath(path);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  return forwardWrite(to, request);
}
