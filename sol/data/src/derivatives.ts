import type { CoinGeckoClient } from "./client.ts";
import { arr, isoFromSec, num, numOrNull, obj, str, strOrNull } from "./parse.ts";
import { COIN_IDS, SOLANA_PERP_EXCHANGES } from "./pools.ts";
import type { Sourced } from "./sourced.ts";

/**
 * Perpetual tickers (coingecko.derivatives): GET /derivatives with coin_ids, exchange_ids and contract_type filters.
 * Only tickers traded in the last 24 hours come back. Open interest and volume are in USD. funding_rate is CoinGecko's
 * number as given, in percent per the venue's funding interval (Hyperliquid, Drift, Pacifica and Lighter fund hourly).
 * Signals only: these numbers can wake the council and make it more careful, never raise a limit (DES-970).
 */

export interface PerpTicker {
  exchangeId: string;
  market: string;
  symbol: string;
  coinId: string | null;
  price: number;
  indexPrice: number | null;
  /** (price - index) / index, in percent, as CoinGecko gives it. */
  basisPct: number | null;
  /** Funding rate in percent per funding interval; positive = longs pay shorts. */
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  volume24hUsd: number | null;
  /** ISO time of the last trade. */
  lastTradedAt: string;
}

export interface PerpSummary {
  tickers: PerpTicker[];
  /** Sum of open interest across the tickers that report it, in USD. */
  openInterestUsd: number;
  /** Funding rate in percent, weighted by open interest; null when no ticker reports both. */
  fundingRatePct: number | null;
  /** Exchanges asked for that returned no ticker (e.g. no trade in 24 h). */
  missing: string[];
}

export interface DerivativesOptions {
  coinIds?: readonly string[];
  exchangeIds?: readonly string[];
}

const DERIVATIVES_TTL_MS = 60_000;

export async function getDerivatives(
  client: CoinGeckoClient,
  options: DerivativesOptions = {},
): Promise<Sourced<PerpSummary>> {
  const coinIds = options.coinIds ?? [COIN_IDS.sol];
  const exchangeIds = options.exchangeIds ?? SOLANA_PERP_EXCHANGES;
  const fetched = await client.get(
    "core",
    "/derivatives",
    {
      coin_ids: coinIds.join(","),
      exchange_ids: exchangeIds.join(","),
      contract_type: "perpetual",
      per_page: 250,
    },
    DERIVATIVES_TTL_MS,
  );
  const tickers = readDerivatives(fetched.body).filter((t) => exchangeIds.includes(t.exchangeId));
  return client.sourced("coingecko.derivatives", fetched, summarize(tickers, exchangeIds));
}

export function summarize(tickers: PerpTicker[], exchangeIds: readonly string[]): PerpSummary {
  let oi = 0;
  let weighted = 0;
  let weight = 0;
  for (const t of tickers) {
    if (t.openInterestUsd === null) continue;
    oi += t.openInterestUsd;
    if (t.fundingRatePct !== null) {
      weighted += t.fundingRatePct * t.openInterestUsd;
      weight += t.openInterestUsd;
    }
  }
  const present = new Set(tickers.map((t) => t.exchangeId));
  return {
    tickers,
    openInterestUsd: oi,
    fundingRatePct: weight > 0 ? weighted / weight : null,
    missing: exchangeIds.filter((id) => !present.has(id)),
  };
}

export function readDerivatives(body: unknown): PerpTicker[] {
  return arr(body, "derivatives").map((item, i) => {
    const what = `derivatives[${i}]`;
    const r = obj(item, what);
    return {
      exchangeId: str(r.exchange_id, `${what}.exchange_id`),
      market: str(r.market, `${what}.market`),
      symbol: str(r.symbol, `${what}.symbol`),
      coinId: strOrNull(r.coin_id),
      price: num(r.price, `${what}.price`),
      indexPrice: numOrNull(r.index),
      basisPct: numOrNull(r.basis),
      fundingRatePct: numOrNull(r.funding_rate),
      openInterestUsd: numOrNull(r.open_interest),
      volume24hUsd: numOrNull(r.volume_24h),
      lastTradedAt: isoFromSec(num(r.last_traded_at, `${what}.last_traded_at`)),
    };
  });
}
