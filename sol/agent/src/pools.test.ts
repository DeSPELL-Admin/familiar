import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { CoinGeckoClient, keylessConfig, ORCA_SOL_USDC } from "@familiar/sol-data";
import { Agent } from "./app.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { createHttpServer } from "./http.ts";
import { CoinGeckoPools, DemoPools, readPool } from "./pools.ts";

/** GeckoTerminal's answer for the Orca SOL/USDC pool on 2026-12-09, cut to the fields read. */
const POOL_BODY = {
  data: {
    id: "solana_Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    type: "pool",
    attributes: {
      address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
      name: "SOL / USDC",
      pool_fee_percentage: null,
      reserve_in_usd: "14119805.011",
      volume_usd: { m5: "162014.473935306", h1: "3317909.88809875", h24: "65915583.0587504" },
      transactions: { h24: { buys: 35047, sells: 39694, buyers: 3517, sellers: 4991 } },
    },
  },
};

function setup(answer: () => { status: number; body: unknown }) {
  const clock = fixedClock("2026-12-09T03:00:00.000Z");
  const urls: string[] = [];
  const client = new CoinGeckoClient({
    config: keylessConfig(),
    fetch: async (url) => {
      urls.push(url);
      const { status, body } = answer();
      return { status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    },
    now: () => Date.parse(clock.now()),
    sleep: async () => {},
    maxRetries: 0,
  });
  return { clock, urls, pools: new CoinGeckoPools(client) };
}

describe("pool cards (GET /pools)", () => {
  it("reads the mainnet pool's 24 h volume, liquidity and trades, and works out the pool's fee yield", async () => {
    const { clock, urls, pools } = setup(() => ({ status: 200, body: POOL_BODY }));
    const [card] = await pools.pools();
    assert.equal(urls.length, 1);
    assert.equal(
      urls[0],
      "https://api.geckoterminal.com/api/v2/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    );
    assert.deepEqual(card, {
      id: "sol-usdc",
      name: "SOL / USDC",
      dex: "orca",
      network: "solana",
      pool: ORCA_SOL_USDC.address,
      poolFee: 0.0004,
      volume24hUsd: 65915583.0587504,
      tvlUsd: 14119805.011,
      tradesPerDay: 35047 + 39694,
      feeAprEstimate: (65915583.0587504 * 0.0004 * 365) / 14119805.011,
      provider: "coingecko",
      fetchedAt: clock.now(),
    });
    // About 68% a year for the whole pool at its own 0.04% fee.
    assert.ok(Math.abs((card?.feeAprEstimate ?? 0) - 0.6816) < 0.001);
  });

  it("asks CoinGecko at most once in five minutes", async () => {
    const { clock, urls, pools } = setup(() => ({ status: 200, body: POOL_BODY }));
    await pools.pools();
    clock.advance(4);
    const [cached] = await pools.pools();
    assert.equal(urls.length, 1);
    assert.equal(cached?.fetchedAt, "2026-12-09T03:00:00.000Z");
    clock.advance(2);
    const [fresh] = await pools.pools();
    assert.equal(urls.length, 2);
    assert.equal(fresh?.fetchedAt, "2026-12-09T03:06:00.000Z");
  });

  it("keeps the last good numbers through a failed read, and gives nulls before the first", async () => {
    let status = 500;
    const { clock, pools } = setup(() => ({ status, body: status === 200 ? POOL_BODY : { error: "down" } }));
    const [none] = await pools.pools();
    assert.equal(none?.volume24hUsd, null);
    assert.equal(none?.tvlUsd, null);
    assert.equal(none?.tradesPerDay, null);
    assert.equal(none?.feeAprEstimate, null);
    assert.equal(none?.fetchedAt, null);
    assert.equal(none?.poolFee, 0.0004);

    status = 200;
    const [good] = await pools.pools();
    clock.advance(6);
    status = 429;
    const [kept] = await pools.pools();
    assert.deepEqual(kept, good);
    assert.equal(kept?.fetchedAt, "2026-12-09T03:00:00.000Z");
  });

  it("leaves a number it cannot read as null, and no yield without liquidity", () => {
    assert.deepEqual(
      readPool({ data: { attributes: { volume_usd: { h24: "abc" }, reserve_in_usd: "-1", transactions: {} } } }),
      { volume24hUsd: null, tvlUsd: null, trades24h: null },
    );
    assert.deepEqual(readPool(null), { volume24hUsd: null, tvlUsd: null, trades24h: null });
  });

  it("serves the cards over HTTP, the demo's marked demo", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const demo = new FakeData(clock);
    const agent = new Agent({
      data: demo,
      stakePool: demo,
      program: new FakeProgram(clock, [demoVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [DEMO_VAULT],
      pools: new DemoPools(clock),
    });
    const server = createHttpServer({ agent, adminToken: null });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/pools`);
      assert.equal(res.status, 200);
      const cards = (await res.json()) as { id: string; provider: string; pool: string }[];
      assert.deepEqual(
        cards.map((c) => [c.id, c.provider, c.pool]),
        [["sol-usdc", "demo", ORCA_SOL_USDC.address]],
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const bare = new Agent({
      data: demo,
      stakePool: demo,
      program: new FakeProgram(clock, [demoVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [DEMO_VAULT],
    });
    assert.deepEqual(await bare.pools(), []);
  });
});
