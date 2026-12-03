import type { NextRequest } from "next/server";
import { proxyGet } from "../../../../lib/server-proxy.ts";

/** One vault's scored decisions and tier ladder from the scorer (`GET /scorer/vault` on the server, DES-828). */
export async function GET(request: NextRequest): Promise<Response> {
  const chain = request.nextUrl.searchParams.get("chain") ?? "";
  const vault = request.nextUrl.searchParams.get("vault") ?? "";
  const query = new URLSearchParams({ chain, vault });
  return proxyGet(`/scorer/vault?${query}`);
}
