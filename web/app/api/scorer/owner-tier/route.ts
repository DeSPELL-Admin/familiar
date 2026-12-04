import type { NextRequest } from "next/server";
import { forwardPost } from "../../../../lib/server-forward.ts";

/**
 * The owner sent a tier change from their wallet: the scorer checks the transaction on chain and logs it
 * (`POST /scorer/owner-tier` on the server, DES-828).
 */
export function POST(request: NextRequest): Promise<Response> {
  return forwardPost("/scorer/owner-tier", request);
}
