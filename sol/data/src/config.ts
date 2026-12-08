/**
 * Which CoinGecko API we call, and how (DES-963).
 *
 *   keyless   no key: the public CoinGecko API for coin endpoints (simple price, coin charts, derivatives), and the
 *             public GeckoTerminal API for onchain endpoints, because api.coingecko.com refuses /onchain without a key.
 *             GeckoTerminal is CoinGecko's onchain product and returns the same JSON.
 *   demo      a Demo key: api.coingecko.com/api/v3 with the x-cg-demo-api-key header, onchain under /onchain.
 *   analyst   a paid key (Analyst, Lite, Pro, Enterprise): pro-api.coingecko.com/api/v3 with x-cg-pro-api-key. Adds the
 *             trades time-range endpoint (30 days of pool trades) and longer OHLCV history.
 *
 * Root URLs and headers: docs.coingecko.com/reference/authentication and /demo/reference/authentication.
 * The key only ever travels in a header, never in a URL, so URLs are safe to log and to put in errors.
 */

export type CoinGeckoPlan = "keyless" | "demo" | "analyst";

export interface CoinGeckoConfig {
  plan: CoinGeckoPlan;
  /** Root for coin endpoints, e.g. https://api.coingecko.com/api/v3 */
  coreBase: string;
  /** Root for onchain (GeckoTerminal) endpoints, e.g. https://api.coingecko.com/api/v3/onchain */
  onchainBase: string;
  /** Headers sent with every request; holds the key when there is one. */
  headers: Readonly<Record<string, string>>;
  /**
   * Least time between two requests to the same host, in ms. Keeps us under the per-minute limits:
   * keyless is IP-based (GeckoTerminal answered 429 after about 10 calls in a minute on 2026-12-08), Demo is
   * 100 calls/min, Analyst 500 calls/min.
   */
  minIntervalMs: number;
}

export const COINGECKO_PUBLIC_BASE = "https://api.coingecko.com/api/v3";
export const COINGECKO_PRO_BASE = "https://pro-api.coingecko.com/api/v3";
export const GECKOTERMINAL_PUBLIC_BASE = "https://api.geckoterminal.com/api/v2";

/** Plan names accepted in COINGECKO_PLAN that use the paid (pro-api) root. */
const PAID_PLAN_NAMES = new Set(["analyst", "lite", "pro", "enterprise", "paid"]);

export interface CoinGeckoEnv {
  COINGECKO_API_KEY?: string | undefined;
  COINGECKO_PLAN?: string | undefined;
}

/**
 * The config for the given environment. No key means keyless, whatever COINGECKO_PLAN says. A key with no plan is
 * taken as a paid (Analyst) key, the plan Familiar applies for; set COINGECKO_PLAN=demo for a Demo key.
 */
export function configFromEnv(env: CoinGeckoEnv = process.env): CoinGeckoConfig {
  const key = env.COINGECKO_API_KEY?.trim() ?? "";
  const planName = env.COINGECKO_PLAN?.trim().toLowerCase() ?? "";
  if (key === "") return keylessConfig();
  if (planName === "demo") return demoConfig(key);
  if (planName === "" || PAID_PLAN_NAMES.has(planName)) return analystConfig(key);
  throw new Error(`COINGECKO_PLAN must be "demo" or "analyst" (got "${planName}")`);
}

export function keylessConfig(): CoinGeckoConfig {
  return {
    plan: "keyless",
    coreBase: COINGECKO_PUBLIC_BASE,
    onchainBase: GECKOTERMINAL_PUBLIC_BASE,
    headers: { accept: "application/json" },
    minIntervalMs: 6_000,
  };
}

export function demoConfig(apiKey: string): CoinGeckoConfig {
  return {
    plan: "demo",
    coreBase: COINGECKO_PUBLIC_BASE,
    onchainBase: `${COINGECKO_PUBLIC_BASE}/onchain`,
    headers: { accept: "application/json", "x-cg-demo-api-key": apiKey },
    minIntervalMs: 650,
  };
}

export function analystConfig(apiKey: string): CoinGeckoConfig {
  return {
    plan: "analyst",
    coreBase: COINGECKO_PRO_BASE,
    onchainBase: `${COINGECKO_PRO_BASE}/onchain`,
    headers: { accept: "application/json", "x-cg-pro-api-key": apiKey },
    minIntervalMs: 130,
  };
}
