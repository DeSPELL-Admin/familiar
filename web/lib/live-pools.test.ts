import assert from "node:assert/strict";
import { test } from "node:test";
import { isRealPool, LIVE_PRICE_MAX_AGE_MS, livePrices, withLivePrice } from "./live-pools.ts";
import { DEPLOYMENTS } from "./onchain.ts";
import { POOLS } from "./pools.ts";

const now = Date.parse("2026-12-04T12:00:00Z");
const at = (ago: number) => new Date(now - ago).toISOString();

test("live prices: matched by chain and pool id, in quote per base, and only while fresh", () => {
  const body = {
    pools: [
      {
        chain: "unichain-sepolia",
        poolId: DEPLOYMENTS["eth-usdc"].poolId.toUpperCase().replace("0X", "0x"),
        price: 2501.5,
        observedAt: at(5_000),
      },
      // Hedera's pool price is HBAR per tUSD: the screen shows its inverse.
      { chain: "hedera-testnet", poolId: DEPLOYMENTS["hbar-usdc"].poolId, price: 20, observedAt: at(5_000) },
      { chain: "unichain-sepolia", poolId: "0xdead", price: 1, observedAt: at(0) },
    ],
  };
  assert.deepEqual(livePrices(body, now), { "eth-usdc": 2501.5, "hbar-usdc": 0.05 });
  const stale = { pools: [{ ...body.pools[0], observedAt: at(LIVE_PRICE_MAX_AGE_MS + 1) }] };
  assert.deepEqual(livePrices(stale, now), {});
  assert.deepEqual(livePrices({ error: "server_unreachable" }, now), {});
  assert.deepEqual(livePrices({ pools: [{ ...body.pools[1], price: 0 }] }, now), {});
});

test("a vault is real only with a live price and a running executor", () => {
  const [eth, hbar] = POOLS;
  assert.ok(eth && hbar);
  const live = { prices: { "eth-usdc": 2501.5 }, executor: true };
  assert.equal(isRealPool(eth, live), true);
  assert.equal(isRealPool(hbar, live), false);
  assert.equal(isRealPool(eth, { ...live, executor: false }), false);
  assert.equal(withLivePrice(eth, live).price, 2501.5);
  assert.equal(withLivePrice(hbar, live), hbar);
});
