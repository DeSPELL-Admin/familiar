/**
 * The reference price: a mainnet USD price from CoinGecko's simple price endpoint (SOL by default; JUP for the
 * JUP/USDC pool).
 * Keyless by default (public API, low rate limit). With COINGECKO_API_KEY it uses the plan in COINGECKO_PLAN,
 * the same names as sol/data: "analyst" (default with a key; also lite, pro, enterprise) -> pro-api.coingecko.com,
 * "demo" -> api.coingecko.com with the demo header.
 */

export interface ReferencePrice {
  /** USD per token (SOL unless fetched for another coin). */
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

export function coinGeckoRequest(
  options: Pick<CoinGeckoOptions, "apiKey" | "plan">,
  coinId = "solana",
): {
  url: string;
  headers: Record<string, string>;
} {
  const path = `/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=usd&include_last_updated_at=true&precision=full`;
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
  return fetchUsdPrice("solana", "SOL", options);
}

/** USD per token for one CoinGecko coin id (`label` names it in errors). */
export async function fetchUsdPrice(
  coinId: string,
  label: string,
  options: CoinGeckoOptions = {},
): Promise<ReferencePrice> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const { url, headers } = coinGeckoRequest(options, coinId);
  const response = await doFetch(url, { headers });
  if (!response.ok) throw new Error(`CoinGecko simple price: HTTP ${response.status}`);
  const body = (await response.json()) as Record<string, { usd?: unknown; last_updated_at?: unknown } | undefined>;
  const price = body[coinId]?.usd;
  const updatedAt = body[coinId]?.last_updated_at;
  if (typeof price !== "number" || !(price > 0)) throw new Error(`CoinGecko simple price: no ${label}/USD price`);
  const fetchedAtMs = now();
  return {
    price,
    updatedAtMs: typeof updatedAt === "number" ? updatedAt * 1000 : fetchedAtMs,
    fetchedAtMs,
    source: "coingecko",
  };
}
