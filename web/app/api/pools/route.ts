import { serverUrl } from "../../../lib/server-proxy.ts";

interface PoolStatus {
  poolId?: unknown;
  snapshot?: { price?: unknown; observedAt?: unknown; blockNumber?: unknown } | null;
}

/**
 * Each pool's latest price from the collector's snapshots (`GET /collector` on the server, DES-825), cut down to what
 * the new-vault screen needs: chain, pool id, price (token1 per token0) and when it was read.
 */
export async function GET(): Promise<Response> {
  let body: { chains?: { chain?: unknown; pools?: PoolStatus[] }[] };
  try {
    const res = await fetch(`${serverUrl()}/collector`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!res.ok) return Response.json({ error: `the server answered ${res.status}` }, { status: 502 });
    body = await res.json();
  } catch {
    return Response.json(
      { error: "server_unreachable", reason: "the Familiar server did not answer" },
      { status: 502 },
    );
  }
  const pools = (body.chains ?? []).flatMap((c) =>
    (c.pools ?? []).flatMap((p) => {
      const s = p.snapshot;
      if (!s || typeof s.price !== "number" || !(s.price > 0) || typeof s.observedAt !== "string") return [];
      return [{ chain: c.chain, poolId: p.poolId, price: s.price, observedAt: s.observedAt }];
    }),
  );
  return Response.json({ pools });
}
