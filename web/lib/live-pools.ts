import { DEPLOYMENTS, quotePerBase } from "./onchain.ts";
import { POOLS, type PoolOption } from "./pools.ts";

/** A snapshot older than this is not a price to open a range around. */
export const LIVE_PRICE_MAX_AGE_MS = 15 * 60_000;

export interface LiveSetup {
  /** Pools with a fresh on-chain price, in screen units (quote per base). */
  prices: Partial<Record<PoolOption["id"], number>>;
  /** Whether the executor answers, so a vault can get its agent wallet. */
  executor: boolean;
}

export const NO_LIVE_SETUP: LiveSetup = { prices: {}, executor: false };

/** Screen prices from `/api/pools`: our pool on each chain, matched by pool id, when its snapshot is fresh. */
export function livePrices(body: unknown, nowMs: number): LiveSetup["prices"] {
  const out: LiveSetup["prices"] = {};
  const list = typeof body === "object" && body !== null ? (body as { pools?: unknown }).pools : null;
  if (!Array.isArray(list)) return out;
  for (const pool of POOLS) {
    const d = DEPLOYMENTS[pool.id];
    const hit = list.find(
      (p): p is { price: number; observedAt: string } =>
        typeof p === "object" &&
        p !== null &&
        p.chain === d.chain &&
        typeof p.poolId === "string" &&
        p.poolId.toLowerCase() === d.poolId.toLowerCase() &&
        typeof p.price === "number" &&
        p.price > 0 &&
        typeof p.observedAt === "string",
    );
    if (!hit) continue;
    const age = nowMs - Date.parse(hit.observedAt);
    if (!(age <= LIVE_PRICE_MAX_AGE_MS)) continue;
    out[pool.id] = quotePerBase(d, hit.price);
  }
  return out;
}

/** A pool picked while the setup is still loading waits at most this long, then the vault is simulated. */
export const LIVE_SETUP_TIMEOUT_MS = 5_000;

/** Any address works for asking whether the executor runs: it answers 503 `executor_off` when it does not. */
const PROBE_OWNER = "0x0000000000000000000000000000000000000001";

/** Reads the live prices and whether the executor runs; anything unreachable counts as not live. */
export async function readLiveSetup(get: typeof fetch = fetch, nowMs = Date.now()): Promise<LiveSetup> {
  const init = { cache: "no-store", signal: AbortSignal.timeout(LIVE_SETUP_TIMEOUT_MS) } as const;
  const [prices, executor] = await Promise.all([
    get("/api/pools", init)
      .then(async (res) => (res.ok ? livePrices(await res.json(), nowMs) : {}))
      .catch(() => ({})),
    get(`/api/agents/${PROBE_OWNER}`, init)
      .then((res) => res.ok)
      .catch(() => false),
  ]);
  return { prices, executor };
}

/** The pool with its live price when there is one. */
export function withLivePrice(pool: PoolOption, live: LiveSetup): PoolOption {
  const price = live.prices[pool.id];
  return price === undefined ? pool : { ...pool, price };
}

/** A vault on this pool is made for real: its price is live and the executor can give it an agent wallet. */
export function isRealPool(pool: PoolOption, live: LiveSetup): boolean {
  return live.executor && live.prices[pool.id] !== undefined;
}
