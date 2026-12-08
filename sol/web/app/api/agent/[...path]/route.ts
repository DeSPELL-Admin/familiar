import type { NextRequest } from "next/server";
import {
  agentReadPath,
  agentWritePath,
  forwardRead,
  forwardWrite,
  useOwnerCheck as installOwnerCheck,
} from "../../../../lib/agent-proxy.ts";
import { walletOwnerCheck } from "../../../../lib/owner-check.ts";

// Writes go through only for the vault's owner, proven by a Phantom signature over the request (DES-972).
installOwnerCheck(walletOwnerCheck());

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
