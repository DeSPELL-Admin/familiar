/**
 * The reference price: mainnet SOL/USD from CoinGecko's simple price endpoint.
 * Keyless by default (public API, low rate limit). With COINGECKO_API_KEY it uses the plan in COINGECKO_PLAN,
 * the same names as sol/data: "analyst" (default with a key; also lite, pro, enterprise) -> pro-api.coingecko.com,
 * "demo" -> api.coingecko.com with the demo header.
 */

export interface ReferencePrice {
  /** USD per SOL. */
  price: number;
  /** When CoinGecko last updated the price (unix ms). */
  updatedAtMs: number;
  /** When we fetched it (unix ms). */
  fetchedAtMs: number;
  source: "coingecko";
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;

export interface CoinGeckoOptions {
  apiKey?: string | undefined;
  plan?: string | undefined;
  fetch?: FetchLike;
  now?: () => number;
}

export function coinGeckoRequest(options: Pick<CoinGeckoOptions, "apiKey" | "plan">): {
  url: string;
  headers: Record<string, string>;
} {
  const path = "/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true&precision=full";
  const headers: Record<string, string> = { accept: "application/json" };
  if (!options.apiKey) return { url: `https://api.coingecko.com/api/v3${path}`, headers };
  if ((options.plan ?? "").toLowerCase() === "demo") {
    headers["x-cg-demo-api-key"] = options.apiKey;
    return { url: `https://api.coingecko.com/api/v3${path}`, headers };
  }
  headers["x-cg-pro-api-key"] = options.apiKey;
  return { url: `https://pro-api.coingecko.com/api/v3${path}`, headers };
}

export function coinGeckoOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): CoinGeckoOptions {
  return { apiKey: env.COINGECKO_API_KEY || undefined, plan: env.COINGECKO_PLAN || undefined };
}

export async function fetchSolUsd(options: CoinGeckoOptions = {}): Promise<ReferencePrice> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const { url, headers } = coinGeckoRequest(options);
  const response = await doFetch(url, { headers });
  if (!response.ok) throw new Error(`CoinGecko simple price: HTTP ${response.status}`);
  const body = (await response.json()) as { solana?: { usd?: unknown; last_updated_at?: unknown } };
  const price = body.solana?.usd;
  const updatedAt = body.solana?.last_updated_at;
  if (typeof price !== "number" || !(price > 0)) throw new Error("CoinGecko simple price: no SOL/USD price");
  const fetchedAtMs = now();
  return {
    price,
    updatedAtMs: typeof updatedAt === "number" ? updatedAt * 1000 : fetchedAtMs,
    fetchedAtMs,
    source: "coingecko",
  };
}
