import type { NextRequest } from "next/server";
import {
  agentReadPath,
  agentRefreshPath,
  agentWritePath,
  forwardRead,
  forwardRefresh,
  forwardWrite,
  useOwnerCheck as installOwnerCheck,
} from "../../../../lib/agent-proxy.ts";
import { vaultOwnerCheck } from "../../../../lib/owner-check.ts";

// Writes go through only for the vault's owner, proven by a Phantom signature over the request (DES-972), or for a
// chat line by the owner's chat session (DES-1015).
installOwnerCheck(vaultOwnerCheck());

/** The page's way to the sol/agent API (see lib/agent-proxy.ts): its reads, its owner-checked writes,
 * and rebuilding a signature request's transaction, with the admin token added here. */
export async function GET(_request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  const to = agentReadPath(path);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  return forwardRead(to);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  const refresh = agentRefreshPath(path);
  if (refresh) return forwardRefresh(refresh, request);
  const to = agentWritePath(path);
  if (!to) return Response.json({ error: "not_found" }, { status: 404 });
  return forwardWrite(to, request);
}
