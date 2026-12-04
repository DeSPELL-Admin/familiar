import type { NextRequest } from "next/server";
import { forward } from "../../../../lib/server-forward.ts";

/** The `setTier` transaction the owner's wallet sends to raise the tier (`GET /scorer/raise` on the server, DES-828). */
export async function GET(request: NextRequest): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const query = new URLSearchParams({
    chain: params.get("chain") ?? "",
    vault: params.get("vault") ?? "",
    tier: params.get("tier") ?? "",
  });
  return forward("GET", `/scorer/raise?${query}`);
}
