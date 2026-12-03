import type { NextRequest } from "next/server";
import { proxyGet } from "../../../../lib/server-proxy.ts";

/** One vault's decisions and tier changes from the HCS topic (`GET /hcs/vault` on the server). */
export async function GET(request: NextRequest): Promise<Response> {
  const chain = request.nextUrl.searchParams.get("chain") ?? "";
  const vault = request.nextUrl.searchParams.get("vault") ?? "";
  const query = new URLSearchParams({ chain, vault });
  return proxyGet(`/hcs/vault?${query}`);
}
