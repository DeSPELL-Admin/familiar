import { hasPricePath, MAX_WINDOW_MS, readPricePath } from "../../../lib/pool-prices.ts";
import { POOLS, type PoolOption } from "../../../lib/pools.ts";

/**
 * GET /api/pool-prices?pool=hbar-usdc&from=<ms>&to=<ms>: the pool's swap prices in the window and its latest price,
 * for the price path on a move card. Read from the Hedera Mirror Node each time; nothing is kept.
 */
export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const pool = POOLS.find((p) => p.id === q.get("pool"))?.id as PoolOption["id"] | undefined;
  const from = Number(q.get("from"));
  const to = Number(q.get("to"));
  const now = Date.now();
  if (!pool || !hasPricePath(pool)) {
    return Response.json({ error: "pool must be a pool with a public swap log (hbar-usdc)" }, { status: 400 });
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from <= 0 || to <= from || to - from > MAX_WINDOW_MS) {
    return Response.json({ error: "from and to must be Unix ms, from < to, at most 2 days apart" }, { status: 400 });
  }
  if (from >= now) return Response.json({ error: "from must be in the past" }, { status: 400 });
  try {
    const path = await readPricePath(pool, from, Math.min(to, now), now);
    return Response.json(path, { headers: { "cache-control": "public, max-age=30" } });
  } catch {
    return Response.json(
      { error: "mirror_unreachable", reason: "the Hedera Mirror Node did not answer" },
      { status: 502 },
    );
  }
}
