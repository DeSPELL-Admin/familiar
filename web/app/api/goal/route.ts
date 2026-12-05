import type { NextRequest } from "next/server";
import { goalQuery } from "../../../lib/goals.ts";
import { forward, forwardPost, ownerSessionOf } from "../../../lib/server-forward.ts";

/**
 * The owner's goal (DES-932), passed to the server's `/goal`:
 *
 *   GET  /api/goal?chain&vault   the vault's goal, where it stands and the rules the council judges by (public)
 *   POST /api/goal               {"chain","vault","goal"}: sets it, with the owner's session header
 *
 * The server checks the body, the session and the vault's owner; this route only passes the checked query and that one
 * header on.
 */
export function GET(request: NextRequest): Promise<Response> | Response {
  const path = goalQuery(request.nextUrl.searchParams);
  if (!path) return Response.json({ error: "send chain and vault (an address)" }, { status: 400 });
  return forward("GET", path);
}

export function POST(request: NextRequest): Promise<Response> {
  return forwardPost("/goal", request, ownerSessionOf(request));
}
