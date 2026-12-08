import { type CoinGeckoClient, CoinGeckoShapeError } from "./client.ts";
import { arr, isoFromSec, minuteIso, num, obj, segment, solanaAddress, str, strOrNull } from "./parse.ts";
import { ORCA_SOL_USDC, type PoolRef } from "./pools.ts";
import type { Sourced } from "./sourced.ts";

/**
 * Mainnet pool trades (coingecko.pool_trades). The scorer replays them to price fees and LVR (DES-964).
 *
 * Keyless and Demo: GET /networks/{network}/pools/{pool}/trades returns the last 300 trades of the past 24 hours (on
 * Orca SOL/USDC that is about ten minutes). Analyst: GET .../trades/range pages through any window up to 30 days.
 * The result says how much of the asked window it covers, so callers never mistake ten minutes for a day.
 */

export interface PoolTrade {
  id: string;
  txHash: string;
  blockNumber: number;
  /** ISO block time. */
  at: string;
  /** Unix seconds of the block. */
  atSec: number;
  /** buy = the base token (SOL) left the pool; sell = it came in. */
  kind: "buy" | "sell";
  /** Base token amount (SOL), positive. */
  baseAmount: number;
  /** Quote token amount (USDC), positive. */
  quoteAmount: number;
  /** Quote per base for this trade (USDC per SOL). */
  price: number;
  volumeUsd: number;
  trader: string;
}

export interface Coverage {
  /** Start of the window asked for (ISO). */
  requestedFrom: string;
  /** End of the window asked for (ISO). */
  requestedTo: string;
  /** Oldest item returned (ISO), null when nothing came back. */
  from: string | null;
  /** Newest item returned (ISO), null when nothing came back. */
  to: string | null;
  /** True when the data reaches back to `requestedFrom` (or the API said there is nothing older). */
  complete: boolean;
  /** Why the window is not complete, in one English sentence. */
  note?: string;
}

export interface PoolTrades {
  pool: PoolRef;
  /** Oldest first. */
  trades: PoolTrade[];
  coverage: Coverage;
}

export interface PoolTradesOptions {
  pool?: PoolRef;
  /** Window ending now. Analyst: up to 30 days. Keyless/Demo: the API returns at most the last 300 trades. Default 1. */
  days?: number;
  /** Skip trades smaller than this many USD. */
  minVolumeUsd?: number;
  /** Most pages of 300 trades to read on Analyst (30 days of Orca SOL/USDC is far more than this). Default 100. */
  maxPages?: number;
}

const TRADES_TTL_MS = 30_000;
const MAX_RANGE_DAYS = 30;
const DAY_MS = 86_400_000;

export const KEYLESS_TRADES_NOTE =
  "Keyless and Demo plans return only the last 300 trades of the past 24 hours; an Analyst key returns the full window.";

export async function getPoolTrades(
  client: CoinGeckoClient,
  options: PoolTradesOptions = {},
): Promise<Sourced<PoolTrades>> {
  const pool = options.pool ?? ORCA_SOL_USDC;
  const days = options.days ?? 1;
  if (!(days > 0 && days <= MAX_RANGE_DAYS)) throw new RangeError(`days must be in (0, ${MAX_RANGE_DAYS}]`);
  const path = `/networks/${segment(pool.network)}/pools/${solanaAddress(pool.address, "pool")}/trades`;
  const nowMs = client.now();
  const fromMs = nowMs - days * DAY_MS;
  const requestedFrom = new Date(fromMs).toISOString();
  const minVolume = options.minVolumeUsd;
  // The API's "base" is its own choice per pool (USDC on some Orca pools), so name our base token by its mint.
  const token = pool.base.mint;

  if (client.config.plan !== "analyst") {
    const fetched = await client.get(
      "onchain",
      path,
      { trade_volume_in_usd_greater_than: minVolume, token },
      TRADES_TTL_MS,
    );
    const requestedTo = new Date(nowMs).toISOString();
    const page = readTradesPage(fetched.body, pool);
    const trades = page.trades.filter((t) => t.atSec * 1000 >= fromMs).sort(byTime);
    // Complete only when the API gave us something older than the window, or fewer than its 300-trade cap of a
    // 24-hour lookback that already covers the window.
    const reachesBack = trades.length < page.trades.length || (page.trades.length < 300 && days <= 1);
    const coverage = coverageOf(trades, requestedFrom, requestedTo, reachesBack, KEYLESS_TRADES_NOTE);
    return client.sourced("coingecko.pool_trades", fetched, { pool, trades, coverage });
  }

  // The range endpoint takes whole minutes and no time past the server's now, so the window ends at the start of
  // this minute; the coverage reports that end, not our clock.
  const toMs = Math.floor(nowMs / 60_000) * 60_000;
  const requestedTo = new Date(toMs).toISOString();
  const maxPages = options.maxPages ?? 100;
  const seen = new Set<string>();
  const trades: PoolTrade[] = [];
  let cursor: string | undefined;
  let first: { fetchedAt: string; cached: boolean } | undefined;
  let exhausted = false;
  for (let i = 0; i < maxPages; i += 1) {
    const fetched = await client.get(
      "onchain",
      `${path}/range`,
      {
        from: minuteIso(fromMs),
        to: minuteIso(toMs),
        per_page: 300,
        cursor,
        trade_volume_in_usd_greater_than: minVolume,
        token,
      },
      TRADES_TTL_MS,
    );
    first ??= fetched;
    const page = readTradesPage(fetched.body, pool);
    for (const t of page.trades) {
      // The API rounds `from` down to the minute: drop the seconds before the window.
      if (seen.has(t.id) || t.atSec * 1000 < fromMs) continue;
      seen.add(t.id);
      trades.push(t);
    }
    if (page.nextCursor === null) {
      exhausted = true;
      break;
    }
    cursor = page.nextCursor;
  }
  trades.sort(byTime);
  const note = exhausted ? undefined : `Stopped after ${maxPages} pages of 300 trades.`;
  const coverage = coverageOf(trades, requestedFrom, requestedTo, exhausted, note);
  return client.sourced("coingecko.pool_trades", first ?? { fetchedAt: requestedTo, cached: false }, {
    pool,
    trades,
    coverage,
  });
}

function coverageOf(
  trades: readonly PoolTrade[],
  requestedFrom: string,
  requestedTo: string,
  reachesBack: boolean,
  note: string | undefined,
): Coverage {
  const oldest = trades[0];
  const newest = trades.at(-1);
  const coverage: Coverage = {
    requestedFrom,
    requestedTo,
    from: oldest?.at ?? null,
    to: newest?.at ?? null,
    complete: reachesBack,
  };
  if (!reachesBack && note !== undefined) coverage.note = note;
  return coverage;
}

function byTime(a: PoolTrade, b: PoolTrade): number {
  return a.atSec - b.atSec || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * One page of trades. Skips trades CoinGecko flags as anomalous (the API leaves them out by default; this holds even if
 * a caller or plan returns them) and trades with a zero amount on either side, which have no price.
 */
export function readTradesPage(body: unknown, pool: PoolRef): { trades: PoolTrade[]; nextCursor: string | null } {
  const root = obj(body, "trades");
  const data = arr(root.data, "trades.data");
  const meta = root.meta === undefined || root.meta === null ? {} : obj(root.meta, "trades.meta");
  const trades = data
    .map((item, i) => readTrade(item, pool, `trades.data[${i}]`))
    .filter((t): t is PoolTrade => t !== null);
  return { trades, nextCursor: strOrNull(meta.next_cursor) };
}

function readTrade(item: unknown, pool: PoolRef, what: string): PoolTrade | null {
  const row = obj(item, what);
  const a = obj(row.attributes, `${what}.attributes`);
  if (a.is_anomalous === true) return null;
  const fromToken = str(a.from_token_address, `${what}.from_token_address`);
  const toToken = str(a.to_token_address, `${what}.to_token_address`);
  const fromAmount = num(a.from_token_amount, `${what}.from_token_amount`);
  const toAmount = num(a.to_token_amount, `${what}.to_token_amount`);
  let baseAmount: number;
  let quoteAmount: number;
  let kind: PoolTrade["kind"];
  if (fromToken === pool.base.mint && toToken === pool.quote.mint) {
    kind = "sell";
    baseAmount = fromAmount;
    quoteAmount = toAmount;
  } else if (fromToken === pool.quote.mint && toToken === pool.base.mint) {
    kind = "buy";
    baseAmount = toAmount;
    quoteAmount = fromAmount;
  } else {
    throw new CoinGeckoShapeError(`${what}: tokens ${fromToken} -> ${toToken} are not the pool's`);
  }
  if (!(baseAmount > 0 && quoteAmount > 0)) return null;
  const at = str(a.block_timestamp, `${what}.block_timestamp`);
  const atMs = Date.parse(at);
  if (Number.isNaN(atMs)) throw new CoinGeckoShapeError(`${what}.block_timestamp: not a time`);
  const atSec = Math.floor(atMs / 1000);
  return {
    id: str(row.id, `${what}.id`),
    txHash: str(a.tx_hash, `${what}.tx_hash`),
    blockNumber: num(a.block_number, `${what}.block_number`),
    at: isoFromSec(atSec),
    atSec,
    kind,
    baseAmount,
    quoteAmount,
    price: quoteAmount / baseAmount,
    volumeUsd: num(a.volume_in_usd, `${what}.volume_in_usd`),
    trader: strOrNull(a.tx_from_address) ?? "",
  };
}
