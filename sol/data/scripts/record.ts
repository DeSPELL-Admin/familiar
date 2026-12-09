/**
 * Records real keyless CoinGecko responses and read-only Solana RPC mint accounts into src/fixtures/ for the offline
 * tests (DES-963, DES-969). Run: pnpm -C sol/data record [file ...]. With file names, only those are recorded (the
 * scoring tests pin numbers to the existing candles, so re-record them on purpose only). Uses no key, so the
 * recordings never hold one.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, keylessConfig } from "../src/index.ts";
import {
  COIN_IDS,
  DEVNET_TEST_JITOSOL_MINT,
  DEVNET_TEST_JUP_MINT,
  JITOSOL_MINT,
  JUP_MINT,
  ORCA_JUP_USDC,
  ORCA_SOL_USDC,
  SOLANA_PERP_EXCHANGES,
  USDC_MINT,
  WSOL_MINT,
} from "../src/pools.ts";
import { rpcBody, SOLANA_DEVNET_RPC, SOLANA_MAINNET_RPC } from "../src/solana-rpc.ts";
import { SAFETY_EXAMPLES } from "./safety-examples.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "src", "fixtures");
const client = new CoinGeckoClient({ config: keylessConfig(), minIntervalMs: 3_000 });
const pool = `/networks/solana/pools/${ORCA_SOL_USDC.address}`;
const jupPool = `/networks/solana/pools/${ORCA_JUP_USDC.address}`;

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
    // The last 1,000 minutes (about 17 hours) of 1-minute candles: the outside volatility signal (DES-970).
    file: "pool-ohlcv-1m.json",
    kind: "onchain",
    path: `${pool}/ohlcv/minute`,
    query: { aggregate: 1, currency: "usd", limit: 1000, token: WSOL_MINT },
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
  // JUP/USDC (DES-991): the JUP pool's candles, JUP and SOL perps in one answer, JUP and SOL prices in one answer.
  {
    file: "pool-ohlcv-15m-jup.json",
    kind: "onchain",
    path: `${jupPool}/ohlcv/minute`,
    query: { aggregate: 15, currency: "usd", limit: 1000, token: JUP_MINT },
  },
  {
    file: "pool-ohlcv-1m-jup.json",
    kind: "onchain",
    path: `${jupPool}/ohlcv/minute`,
    query: { aggregate: 1, currency: "usd", limit: 1000, token: JUP_MINT },
  },
  {
    file: "derivatives-sol-jup.json",
    kind: "core",
    path: "/derivatives",
    query: {
      coin_ids: `${COIN_IDS.sol},${COIN_IDS.jup}`,
      exchange_ids: SOLANA_PERP_EXCHANGES.join(","),
      contract_type: "perpetual",
      per_page: 250,
    },
  },
  {
    file: "simple-price-jup.json",
    kind: "core",
    path: "/simple/price",
    query: {
      ids: `${COIN_IDS.jup},${COIN_IDS.sol}`,
      vs_currencies: "usd",
      include_last_updated_at: true,
      precision: "full",
    },
  },
  { file: "token-info-sol.json", kind: "onchain", path: `/networks/solana/tokens/${WSOL_MINT}/info`, query: {} },
  { file: "token-info-usdc.json", kind: "onchain", path: `/networks/solana/tokens/${USDC_MINT}/info`, query: {} },
  { file: "token-info-jup.json", kind: "onchain", path: `/networks/solana/tokens/${JUP_MINT}/info`, query: {} },
  { file: "token-info-jitosol.json", kind: "onchain", path: `/networks/solana/tokens/${JITOSOL_MINT}/info`, query: {} },
  {
    file: "token-info-usdt.json",
    kind: "onchain",
    path: `/networks/solana/tokens/${SAFETY_EXAMPLES.usdt}/info`,
    query: {},
  },
  {
    file: "token-info-usdc-lookalike.json",
    kind: "onchain",
    path: `/networks/solana/tokens/${SAFETY_EXAMPLES.usdcLookalike}/info`,
    query: {},
  },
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

/** Mint accounts (and the JUP Whirlpool), one getAccountInfo each (read only). */
const mints: Array<{ file: string; rpc: string; address: string }> = [
  { file: "mint-sol.json", rpc: SOLANA_MAINNET_RPC, address: WSOL_MINT },
  { file: "mint-usdc.json", rpc: SOLANA_MAINNET_RPC, address: USDC_MINT },
  { file: "mint-jup.json", rpc: SOLANA_MAINNET_RPC, address: JUP_MINT },
  { file: "mint-jitosol.json", rpc: SOLANA_MAINNET_RPC, address: JITOSOL_MINT },
  { file: "mint-usdt.json", rpc: SOLANA_MAINNET_RPC, address: SAFETY_EXAMPLES.usdt },
  { file: "mint-usdc-lookalike.json", rpc: SOLANA_MAINNET_RPC, address: SAFETY_EXAMPLES.usdcLookalike },
  { file: "mint-devnet-usdc.json", rpc: SOLANA_DEVNET_RPC, address: SAFETY_EXAMPLES.devnetUsdc },
  { file: "mint-devnet-jitosol.json", rpc: SOLANA_DEVNET_RPC, address: DEVNET_TEST_JITOSOL_MINT },
  { file: "mint-devnet-jup.json", rpc: SOLANA_DEVNET_RPC, address: DEVNET_TEST_JUP_MINT },
  // Not a mint: the JUP/USDC Whirlpool account (DES-991), read the same way.
  { file: "whirlpool-4ui9.json", rpc: SOLANA_MAINNET_RPC, address: ORCA_JUP_USDC.address },
];

const only = new Set(process.argv.slice(2));
const wanted = (file: string) => only.size === 0 || only.has(file);

await mkdir(out, { recursive: true });
for (const m of mints) {
  if (!wanted(m.file)) continue;
  const res = await fetch(m.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rpcBody(m.address),
  });
  const body = (await res.json()) as { error?: unknown };
  // Never save a rate limit or an error as if it were the account.
  if (res.status !== 200 || body.error !== undefined) {
    throw new Error(`${m.file}: RPC ${res.status} ${JSON.stringify(body.error ?? body).slice(0, 200)}`);
  }
  const recordedAt = new Date().toISOString();
  await writeFile(join(out, m.file), `${JSON.stringify({ url: m.rpc, address: m.address, recordedAt, body })}\n`);
  console.log(`${m.file}  ${recordedAt}  ${m.rpc} ${m.address}`);
}
for (const r of recordings) {
  if (!wanted(r.file)) continue;
  const fetched = await client.get(r.kind, r.path, r.query, 0);
  const body = r.trim === undefined ? fetched.body : r.trim(fetched.body);
  const url = client.url(r.kind, r.path, r.query);
  await writeFile(join(out, r.file), `${JSON.stringify({ url, recordedAt: fetched.fetchedAt, body })}\n`);
  console.log(`${r.file}  ${fetched.fetchedAt}  ${url}`);
}
