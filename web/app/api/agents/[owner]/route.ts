import { proxyGet } from "../../../../lib/server-proxy.ts";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The owner's agent wallet, its gas and ERC-8004 identity on each chain (`GET /agents/:owner`, DES-826). */
export async function GET(_req: Request, ctx: { params: Promise<{ owner: string }> }): Promise<Response> {
  const { owner } = await ctx.params;
  if (!ADDRESS.test(owner)) return Response.json({ error: "the owner is not an address" }, { status: 400 });
  return proxyGet(`/agents/${owner}`);
}
