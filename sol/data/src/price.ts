import type { CoinGeckoClient } from "./client.ts";
import { CoinGeckoShapeError } from "./client.ts";
import { isoFromSec, num, numOrNull, obj } from "./parse.ts";
import { COIN_IDS } from "./pools.ts";
import { type ReferenceChip, referenceChip, type Sourced } from "./sourced.ts";

/**
 * Reference prices (coingecko.simple_price): GET /simple/price?ids=...&vs_currencies=...&include_last_updated_at=true.
 * The agent compares the devnet pool price with this one, and the screen's "CoinGecko ref · 12s ago" chip shows how
 * old it is. The age is from the price's own last_updated_at when CoinGecko gives one, else from our fetch.
 */

export interface SimplePrice {
  coinId: string;
  vsCurrency: string;
  price: number;
  /** ISO time CoinGecko last updated this price; our fetch time when it did not say. */
  priceAt: string;
}

export interface SimplePriceOptions {
  ids?: readonly string[];
  vsCurrency?: string;
}

/** CoinGecko refreshes simple prices every 20-60 s; a 15 s cache costs at most one refresh of age. */
const PRICE_TTL_MS = 15_000;

export async function getSimplePrices(
  client: CoinGeckoClient,
  options: SimplePriceOptions = {},
): Promise<Sourced<Record<string, SimplePrice>>> {
  const ids = options.ids ?? [COIN_IDS.sol];
  const vs = (options.vsCurrency ?? "usd").toLowerCase();
  const fetched = await client.get(
    "core",
    "/simple/price",
    { ids: ids.join(","), vs_currencies: vs, include_last_updated_at: true, precision: "full" },
    PRICE_TTL_MS,
  );
  const root = obj(fetched.body, "simple_price");
  const out: Record<string, SimplePrice> = {};
  for (const id of ids) {
    if (root[id] === undefined) continue;
    const row = obj(root[id], `simple_price.${id}`);
    const updated = numOrNull(row.last_updated_at);
    out[id] = {
      coinId: id,
      vsCurrency: vs,
      price: num(row[vs], `simple_price.${id}.${vs}`),
      priceAt: updated === null ? fetched.fetchedAt : isoFromSec(updated),
    };
  }
  return client.sourced("coingecko.simple_price", fetched, out);
}

/** One coin's price; throws when CoinGecko does not know the id. */
export async function getSimplePrice(
  client: CoinGeckoClient,
  coinId: string = COIN_IDS.sol,
  vsCurrency = "usd",
): Promise<Sourced<SimplePrice>> {
  const all = await getSimplePrices(client, { ids: [coinId], vsCurrency });
  const one = all.data[coinId];
  if (one === undefined) throw new CoinGeckoShapeError(`simple_price: no price for ${coinId}`);
  return { ...all, data: one };
}

/** The chip for a reference price, e.g. "CoinGecko ref · 12s ago". */
export function priceChip(price: SimplePrice, nowMs: number = Date.now()): ReferenceChip {
  return referenceChip(price.priceAt, nowMs);
}
