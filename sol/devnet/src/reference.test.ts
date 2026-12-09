import assert from "node:assert/strict";
import { test } from "node:test";
import { coinGeckoRequest, fetchSolUsd, fetchUsdPrice } from "./reference.ts";

test("keyless uses the public API without a key header", () => {
  const { url, headers } = coinGeckoRequest({});
  assert.match(url, /^https:\/\/api\.coingecko\.com\/api\/v3\/simple\/price\?ids=solana/);
  assert.equal(headers["x-cg-pro-api-key"], undefined);
  assert.equal(headers["x-cg-demo-api-key"], undefined);
});

test("a key defaults to the paid API; COINGECKO_PLAN=demo uses the demo header", () => {
  const paid = coinGeckoRequest({ apiKey: "k" });
  assert.match(paid.url, /^https:\/\/pro-api\.coingecko\.com\//);
  assert.equal(paid.headers["x-cg-pro-api-key"], "k");
  const demo = coinGeckoRequest({ apiKey: "k", plan: "Demo" });
  assert.match(demo.url, /^https:\/\/api\.coingecko\.com\//);
  assert.equal(demo.headers["x-cg-demo-api-key"], "k");
});

test("parses the price and CoinGecko's update time", async () => {
  const reading = await fetchSolUsd({
    fetch: async () => new Response(JSON.stringify({ solana: { usd: 142.95, last_updated_at: 1_765_000_000 } })),
    now: () => 1_765_000_012_000,
  });
  assert.deepEqual(reading, {
    price: 142.95,
    updatedAtMs: 1_765_000_000_000,
    fetchedAtMs: 1_765_000_012_000,
    source: "coingecko",
  });
});

test("an HTTP error or a missing price throws", async () => {
  await assert.rejects(fetchSolUsd({ fetch: async () => new Response("", { status: 429 }) }), /HTTP 429/);
  await assert.rejects(fetchSolUsd({ fetch: async () => new Response("{}") }), /no SOL\/USD price/);
});

test("another coin id reads that coin's price", async () => {
  const { url } = coinGeckoRequest({}, "jupiter-exchange-solana");
  assert.match(url, /ids=jupiter-exchange-solana&/);
  const reading = await fetchUsdPrice("jupiter-exchange-solana", "JUP", {
    fetch: async () =>
      new Response(JSON.stringify({ "jupiter-exchange-solana": { usd: 0.2011, last_updated_at: 1_765_000_000 } })),
    now: () => 1_765_000_005_000,
  });
  assert.equal(reading.price, 0.2011);
  await assert.rejects(
    fetchUsdPrice("jupiter-exchange-solana", "JUP", {
      fetch: async () => new Response(JSON.stringify({ solana: { usd: 60 } })),
    }),
    /no JUP\/USD price/,
  );
});
