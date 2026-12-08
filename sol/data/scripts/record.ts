/**
 * Records real keyless CoinGecko responses into src/fixtures/ for the offline tests (DES-963).
 * Run: pnpm -C sol/data record. Uses no key, so the recordings never hold one.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, keylessConfig } from "../src/index.ts";
import { COIN_IDS, JUP_MINT, ORCA_SOL_USDC, SOLANA_PERP_EXCHANGES, USDC_MINT, WSOL_MINT } from "../src/pools.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "src", "fixtures");
const client = new CoinGeckoClient({ config: keylessConfig(), minIntervalMs: 3_000 });
const pool = `/networks/solana/pools/${ORCA_SOL_USDC.address}`;

const recordings: Array<{
  file: string;
  kind: "core" | "onchain";
  path: string;
  query: Record<string, string | number | boolean>;
  trim?: (body: unknown) => unknown;
}> = [
  { file: "pool-trades.json", kind: "onchain", path: `${pool}/trades`, query: { token: WSOL_MINT } },
  {
    file: "pool-ohlcv-15m.json",
    kind: "onchain",
    path: `${pool}/ohlcv/minute`,
    query: { aggregate: 15, currency: "usd", limit: 1000, token: WSOL_MINT },
  },
  {
    file: "derivatives-sol.json",
    kind: "core",
    path: "/derivatives",
    query: {
      coin_ids: COIN_IDS.sol,
      exchange_ids: SOLANA_PERP_EXCHANGES.join(","),
      contract_type: "perpetual",
      per_page: 250,
    },
  },
  { file: "token-info-sol.json", kind: "onchain", path: `/networks/solana/tokens/${WSOL_MINT}/info`, query: {} },
  { file: "token-info-usdc.json", kind: "onchain", path: `/networks/solana/tokens/${USDC_MINT}/info`, query: {} },
  { file: "token-info-jup.json", kind: "onchain", path: `/networks/solana/tokens/${JUP_MINT}/info`, query: {} },
  {
    file: "simple-price.json",
    kind: "core",
    path: "/simple/price",
    query: {
      ids: `${COIN_IDS.sol},${COIN_IDS.jitoSol}`,
      vs_currencies: "usd",
      include_last_updated_at: true,
      precision: "full",
    },
  },
  {
    file: "jitosol-sol-30d.json",
    kind: "core",
    path: `/coins/${COIN_IDS.jitoSol}/market_chart`,
    query: { vs_currency: "sol", days: 30, precision: "full" },
    // Only the price ratio is read; market caps and volumes would triple the file.
    trim: (body) => ({ prices: (body as { prices: unknown }).prices }),
  },
];

await mkdir(out, { recursive: true });
for (const r of recordings) {
  const fetched = await client.get(r.kind, r.path, r.query, 0);
  const body = r.trim === undefined ? fetched.body : r.trim(fetched.body);
  const url = client.url(r.kind, r.path, r.query);
  await writeFile(join(out, r.file), `${JSON.stringify({ url, recordedAt: fetched.fetchedAt, body })}\n`);
  console.log(`${r.file}  ${fetched.fetchedAt}  ${url}`);
}
