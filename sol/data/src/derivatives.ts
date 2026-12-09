import type { CoinGeckoClient } from "./client.ts";
import { arr, isoFromSec, num, numOrNull, obj, str, strOrNull } from "./parse.ts";
import { COIN_IDS, SOLANA_PERP_EXCHANGES } from "./pools.ts";
import type { Sourced } from "./sourced.ts";

/**
 * Perpetual tickers (coingecko.derivatives): GET /derivatives with coin_ids, exchange_ids and contract_type filters.
 * Only tickers traded in the last 24 hours come back. Open interest and volume are in USD. funding_rate is CoinGecko's
 * number as given, in percent per the venue's own funding interval; `fundingHourly` turns it into a ratio per hour
 * only for venues whose interval we know (FUNDING_INTERVAL_HOURS), and only those enter the weighted funding.
 * Signals only: these numbers can wake the council and make it more careful, never raise a limit (DES-970).
 */

/**
 * Funding interval per venue, in hours. Hyperliquid, Drift, Pacifica and Lighter settle funding every hour. GMX's
 * funding accrues continuously and CoinGecko does not say over what period its rate is quoted, so GMX is left out of
 * the weighted funding (its open interest still counts).
 */
export const FUNDING_INTERVAL_HOURS: Readonly<Record<string, number>> = {
  hyperliquid: 1,
  drift_protocol: 1,
  pacifica: 1,
  lighter: 1,
};

export interface PerpTicker {
  exchangeId: string;
  market: string;
  symbol: string;
  coinId: string | null;
  price: number;
  indexPrice: number | null;
  /** (price - index) / index, in percent, as CoinGecko gives it. */
  basisPct: number | null;
  /** Funding rate in percent per the venue's funding interval, as CoinGecko gives it; positive = longs pay shorts. */
  fundingRatePct: number | null;
  /** The same as a ratio per hour (0.00001 = 0.001%/h); null when the venue's interval is not known. */
  fundingHourly: number | null;
  openInterestUsd: number | null;
  volume24hUsd: number | null;
  /** ISO time of the last trade. */
  lastTradedAt: string;
}

export interface PerpSummary {
  tickers: PerpTicker[];
  /** Sum of open interest across the tickers that report it, in USD. */
  openInterestUsd: number;
  /** Funding per hour as a ratio, weighted by open interest over tickers with a known interval; null when none. */
  fundingHourly: number | null;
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
  const tickers = readDerivatives(fetched.body).filter(
    (t) => exchangeIds.includes(t.exchangeId) && t.coinId !== null && coinIds.includes(t.coinId),
  );
  return client.sourced("coingecko.derivatives", fetched, summarize(tickers, exchangeIds));
}

/** One coin's part of an answer that asked for several (the sampler's one call for SOL and JUP), summed on its own. */
export function summaryForCoin(
  summary: PerpSummary,
  coinId: string,
  exchangeIds: readonly string[] = SOLANA_PERP_EXCHANGES,
): PerpSummary {
  return summarize(
    summary.tickers.filter((t) => t.coinId === coinId),
    exchangeIds,
  );
}

export function summarize(tickers: PerpTicker[], exchangeIds: readonly string[]): PerpSummary {
  let oi = 0;
  let weighted = 0;
  let weight = 0;
  for (const t of tickers) {
    if (t.openInterestUsd === null) continue;
    oi += t.openInterestUsd;
    if (t.fundingHourly !== null) {
      weighted += t.fundingHourly * t.openInterestUsd;
      weight += t.openInterestUsd;
    }
  }
  const present = new Set(tickers.map((t) => t.exchangeId));
  return {
    tickers,
    openInterestUsd: oi,
    fundingHourly: weight > 0 ? weighted / weight : null,
    missing: exchangeIds.filter((id) => !present.has(id)),
  };
}

export function readDerivatives(body: unknown): PerpTicker[] {
  return arr(body, "derivatives").map((item, i) => {
    const what = `derivatives[${i}]`;
    const r = obj(item, what);
    const exchangeId = str(r.exchange_id, `${what}.exchange_id`);
    const fundingRatePct = numOrNull(r.funding_rate);
    const interval = FUNDING_INTERVAL_HOURS[exchangeId];
    return {
      exchangeId,
      market: str(r.market, `${what}.market`),
      symbol: str(r.symbol, `${what}.symbol`),
      coinId: strOrNull(r.coin_id),
      price: num(r.price, `${what}.price`),
      indexPrice: numOrNull(r.index),
      basisPct: numOrNull(r.basis),
      fundingRatePct,
      fundingHourly: fundingRatePct === null || interval === undefined ? null : fundingRatePct / 100 / interval,
      openInterestUsd: numOrNull(r.open_interest),
      volume24hUsd: numOrNull(r.volume_24h),
      lastTradedAt: isoFromSec(num(r.last_traded_at, `${what}.last_traded_at`)),
    };
  });
}
