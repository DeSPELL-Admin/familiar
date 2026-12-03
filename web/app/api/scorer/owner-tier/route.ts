import type { NextRequest } from "next/server";
import { forward } from "../../../../lib/server-forward.ts";

/**
 * The owner sent a tier change from their wallet: the scorer checks the transaction on chain and logs it
 * (`POST /scorer/owner-tier` on the server, DES-828).
 */
export async function POST(request: NextRequest): Promise<Response> {
  return forward("POST", "/scorer/owner-tier", await request.text());
}
