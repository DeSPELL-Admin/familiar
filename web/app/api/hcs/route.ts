import { proxyGet } from "../../../lib/server-proxy.ts";

/** The HCS topic the decision log is read from (`GET /hcs` on the server). */
export async function GET(): Promise<Response> {
  return proxyGet("/hcs");
}
