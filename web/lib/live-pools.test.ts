import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executorChains,
  isRealPool,
  LIVE_PRICE_MAX_AGE_MS,
  type LiveSetup,
  livePrices,
  readLiveSetup,
  withLivePrice,
} from "./live-pools.ts";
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

test("a vault is real only with a live price and the executor running its chain", () => {
  const [eth, hbar] = POOLS;
  assert.ok(eth && hbar);
  const live: LiveSetup = { prices: { "eth-usdc": 2501.5, "hbar-usdc": 0.05 }, executorChains: ["unichain-sepolia"] };
  assert.equal(isRealPool(eth, live), true);
  assert.equal(isRealPool(hbar, live), false, "the executor does not run Hedera");
  assert.equal(isRealPool(eth, { ...live, executorChains: [] }), false);
  assert.equal(isRealPool(eth, { ...live, prices: {} }), false);
  assert.equal(withLivePrice(eth, live).price, 2501.5);
  assert.equal(withLivePrice(hbar, { ...live, prices: {} }), hbar);
});

test("executor chains: only the chains answered with the agent's balance, not an RPC error", () => {
  const body = {
    owner: "0x0000000000000000000000000000000000000001",
    agent: "0x0000000000000000000000000000000000000002",
    chains: [
      { chain: "unichain-sepolia", balance: "0", registered: false, agentId: null },
      { chain: "hedera-testnet", error: "rpc down" },
    ],
  };
  assert.deepEqual(executorChains(body), ["unichain-sepolia"]);
  assert.deepEqual(executorChains({ error: "executor_off" }), []);
  assert.deepEqual(executorChains(null), []);
});

test("readLiveSetup: a 200 with only one chain on makes only that chain live; a 503 none", async () => {
  const fresh = new Date(now).toISOString();
  const pools = {
    pools: [
      { chain: "unichain-sepolia", poolId: DEPLOYMENTS["eth-usdc"].poolId, price: 2500, observedAt: fresh },
      { chain: "hedera-testnet", poolId: DEPLOYMENTS["hbar-usdc"].poolId, price: 20, observedAt: fresh },
    ],
  };
  const agents = { chains: [{ chain: "hedera-testnet", balance: "1", registered: null, agentId: null }] };
  const get = (agentsStatus: number) =>
    (async (url: string) =>
      Response.json(url === "/api/pools" ? pools : agents, {
        status: url === "/api/pools" ? 200 : agentsStatus,
      })) as unknown as typeof fetch;
  const on = await readLiveSetup(get(200), now);
  assert.deepEqual(on.executorChains, ["hedera-testnet"]);
  const [eth, hbar] = POOLS;
  assert.ok(eth && hbar);
  assert.equal(isRealPool(eth, on), false);
  assert.equal(isRealPool(hbar, on), true);
  assert.deepEqual((await readLiveSetup(get(503), now)).executorChains, []);
});
