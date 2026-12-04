import { CHAT_TURN_ID } from "../../../../lib/council-chat.ts";
import { proxyGet } from "../../../../lib/server-proxy.ts";

/** One chat turn by its id (`GET /chat/:id`, DES-828), while a meeting the line opened runs. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  if (!CHAT_TURN_ID.test(id)) return Response.json({ error: "not a chat turn id" }, { status: 400 });
  return proxyGet(`/chat/${id}`);
}
