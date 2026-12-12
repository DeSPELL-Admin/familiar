import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { CoinGeckoClient, keylessConfig, ORCA_JUP_USDC, ORCA_SOL_USDC } from "@familiar/sol-data";
import { Agent } from "./app.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { createHttpServer } from "./http.ts";
import { CoinGeckoPools, DemoPools, poolStatsOf, readPool } from "./pools.ts";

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

function setup(answer: () => { status: number; body: unknown }, refs?: { id: string; ref: typeof ORCA_SOL_USDC }[]) {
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
  const warnings: string[] = [];
  const pools = new CoinGeckoPools(client, clock, {
    warn: (line) => warnings.push(line),
    // The SOL card alone unless a test names its pools (CARD_POOLS has two since DES-991).
    pools: refs ?? [{ id: "sol-usdc", ref: ORCA_SOL_USDC }],
  });
  return { clock, urls, warnings, pools };
}

describe("pool cards (GET /pools)", () => {
  it("lists SOL/USDC and JUP/USDC, each read from its own mainnet Orca pool (DES-991)", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const urls: string[] = [];
    const client = new CoinGeckoClient({
      config: keylessConfig(),
      fetch: async (url) => {
        urls.push(url);
        return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(POOL_BODY) };
      },
      now: () => Date.parse(clock.now()),
      sleep: async () => {},
      maxRetries: 0,
    });
    const pools = new CoinGeckoPools(client, clock);
    await pools.refresh();
    const cards = await pools.pools();
    assert.deepEqual(
      cards.map((c) => [c.id, c.name, c.pool, c.poolFee, c.provider]),
      [
        ["sol-usdc", "SOL / USDC", ORCA_SOL_USDC.address, 0.0004, "coingecko"],
        ["jup-usdc", "JUP / USDC", "4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP", 0.0004, "coingecko"],
      ],
    );
    assert.deepEqual(
      urls.map((u) => u.split("/pools/")[1]).sort(),
      [ORCA_JUP_USDC.address, ORCA_SOL_USDC.address].sort(),
    );
  });

  it("reads the mainnet pool's 24 h volume, liquidity and trades, and works out the pool's fee yield", async () => {
    const { clock, urls, pools } = setup(() => ({ status: 200, body: POOL_BODY }));
    await pools.refresh();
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

  it("answers at once and refreshes in the background, at most once in half an hour", async () => {
    const { clock, urls, pools } = setup(() => ({ status: 200, body: POOL_BODY }));
    // Before the first read: nulls at once, and one read started.
    const [first] = await pools.pools();
    assert.equal(first?.volume24hUsd, null);
    assert.equal(first?.fetchedAt, null);
    await pools.refresh();
    assert.equal(urls.length, 1);

    clock.advance(29);
    for (let i = 0; i < 5; i += 1) await pools.pools();
    await pools.refresh();
    assert.equal(urls.length, 1);

    clock.advance(2);
    const [stale] = await pools.pools();
    assert.equal(stale?.fetchedAt, "2026-12-09T03:00:00.000Z");
    await pools.refresh();
    assert.equal(urls.length, 2);
    const [fresh] = await pools.pools();
    assert.equal(fresh?.fetchedAt, "2026-12-09T03:31:00.000Z");
  });

  it("keeps the last good numbers through a failed read, and tries again only after half an hour", async () => {
    let status = 500;
    const { clock, urls, warnings, pools } = setup(() => ({
      status,
      body: status === 200 ? POOL_BODY : { error: "down" },
    }));
    await pools.refresh();
    const [none] = await pools.pools();
    assert.equal(none?.volume24hUsd, null);
    assert.equal(none?.tvlUsd, null);
    assert.equal(none?.tradesPerDay, null);
    assert.equal(none?.feeAprEstimate, null);
    assert.equal(none?.fetchedAt, null);
    assert.equal(none?.poolFee, 0.0004);
    assert.equal(warnings.length, 1);

    // The outage costs one read per half hour, however many pages load.
    status = 200;
    for (let i = 0; i < 5; i += 1) await pools.pools();
    await pools.refresh();
    assert.equal(urls.length, 1);

    clock.advance(31);
    await pools.refresh();
    const [good] = await pools.pools();
    assert.equal(good?.fetchedAt, "2026-12-09T03:31:00.000Z");

    clock.advance(31);
    status = 429;
    await pools.refresh();
    const [kept] = await pools.pools();
    assert.deepEqual(kept, good);
    assert.equal(urls.length, 3);
    assert.equal(warnings.length, 2);
  });

  it("treats an answer without the numbers as a failed read, not as a fresh empty pool", async () => {
    let body: unknown = POOL_BODY;
    const { clock, warnings, pools } = setup(() => ({ status: 200, body }));
    await pools.refresh();
    const [good] = await pools.pools();
    clock.advance(31);
    body = { data: { attributes: { reserve_in_usd: "14000000" } } };
    await pools.refresh();
    const [kept] = await pools.pools();
    assert.deepEqual(kept, good);
    assert.match(warnings[0] ?? "", /no 24 h volume, liquidity or trade count/);
  });

  it("sends nothing for a pool address that is not a Solana address, and says so", async () => {
    const { urls, warnings, pools } = setup(
      () => ({ status: 200, body: POOL_BODY }),
      [{ id: "jup-usdc", ref: { ...ORCA_SOL_USDC, address: "not/an-address" } }],
    );
    await pools.refresh();
    const [card] = await pools.pools();
    assert.equal(urls.length, 0);
    assert.equal(card?.volume24hUsd, null);
    assert.match(warnings[0] ?? "", /jup-usdc: could not read \(not\/an-address: not a Solana address\)/);
  });

  it("leaves a number it cannot read as null, and no yield without liquidity", () => {
    assert.deepEqual(
      readPool({ data: { attributes: { volume_usd: { h24: "abc" }, reserve_in_usd: "-1", transactions: {} } } }),
      { volume24hUsd: null, tvlUsd: null, trades24h: null },
    );
    assert.deepEqual(readPool(null), { volume24hUsd: null, tvlUsd: null, trades24h: null });
    const dry = poolStatsOf(
      "sol-usdc",
      ORCA_SOL_USDC,
      { volume24hUsd: 1000, tvlUsd: 0, trades24h: 3 },
      "coingecko",
      null,
    );
    assert.equal(dry.feeAprEstimate, null);
  });

  it("answers while a read is still waiting on CoinGecko", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = new CoinGeckoClient({
      config: keylessConfig(),
      fetch: async () => {
        calls += 1;
        await gate;
        return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(POOL_BODY) };
      },
      now: () => Date.parse(clock.now()),
      sleep: async () => {},
      maxRetries: 0,
    });
    const pools = new CoinGeckoPools(client, clock, {
      warn: () => {},
      pools: [{ id: "sol-usdc", ref: ORCA_SOL_USDC }],
    });
    const reading = pools.refresh();
    // Let the read reach the fetch, which now hangs until released.
    for (let i = 0; i < 20 && calls === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    const [waiting] = await pools.pools();
    assert.equal(waiting?.volume24hUsd, null);
    assert.equal(calls, 1);
    release();
    await reading;
    const [card] = await pools.pools();
    assert.equal(card?.volume24hUsd, 65915583.0587504);
  });

  it("reads again half an hour after a read started, even when the answer came late", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    let calls = 0;
    const client = new CoinGeckoClient({
      config: keylessConfig(),
      fetch: async () => {
        calls += 1;
        // The answer comes a minute later (a queue on the lane, a slow API).
        clock.advance(1);
        return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(POOL_BODY) };
      },
      now: () => Date.parse(clock.now()),
      sleep: async () => {},
      maxRetries: 0,
    });
    const pools = new CoinGeckoPools(client, clock, {
      warn: () => {},
      pools: [{ id: "sol-usdc", ref: ORCA_SOL_USDC }],
    });
    await pools.refresh();
    assert.equal(calls, 1);
    // Half an hour after the first read started, 29 min after its answer: due, and not answered from a cache.
    clock.advance(29);
    await pools.refresh();
    assert.equal(calls, 2);
    const [card] = await pools.pools();
    assert.equal(card?.fetchedAt, "2026-12-09T03:31:00.000Z");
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
        [
          ["sol-usdc", "demo", ORCA_SOL_USDC.address],
          ["jup-usdc", "demo", ORCA_JUP_USDC.address],
        ],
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
