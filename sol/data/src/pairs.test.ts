import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getDerivatives, readDerivatives, summaryForCoin } from "./derivatives.ts";
import { COIN_IDS, ORCA_JUP_USDC, ORCA_SOL_USDC, poolDecimals, SCORING_POOLS } from "./pools.ts";
import { loadScoringContext, lstEconomicsOf, moveEconomicsOf } from "./scoring/context.ts";
import { priceToTick, SOL_USDC_DECIMALS, tickToPrice } from "./scoring/math.ts";
import { DEFAULT_SAMPLES_FILE, samplesFileFor } from "./signals/files.ts";
import { MemorySampleStore } from "./signals/history.ts";
import { SignalWatcher } from "./signals/watch.ts";
import type { RpcFetch } from "./solana-rpc.ts";
import { recording, routeFor, testClient } from "./test-helpers.ts";
import { getWhirlpoolState, readWhirlpool } from "./whirlpool.ts";

/**
 * JUP/USDC (DES-991): the same data and scoring for a vault whose coin is JUP, on responses recorded from the keyless
 * API and mainnet RPC on 2026-12-09 (scripts/record.ts); no network.
 */

const JUP_DECIMALS = { decimalsA: 6, decimalsB: 6 };

type PriceBody = Record<string, { usd: number }>;

describe("JUP/USDC pool reference (DES-991)", () => {
  it("names the mainnet Orca JUP/USDC Whirlpool with JUP's coin id and both tokens' decimals", () => {
    assert.equal(ORCA_JUP_USDC.address, "4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP");
    assert.equal(ORCA_JUP_USDC.base.coinId, COIN_IDS.jup);
    assert.deepEqual(poolDecimals(ORCA_JUP_USDC), JUP_DECIMALS);
    assert.deepEqual(poolDecimals(ORCA_SOL_USDC), SOL_USDC_DECIMALS);
    assert.equal(SCORING_POOLS["jup-usdc"], ORCA_JUP_USDC);
    assert.equal(SCORING_POOLS["sol-usdc"], ORCA_SOL_USDC);
  });

  it("reads the recorded Whirlpool: 0.04%, tick spacing 4, JUP then USDC, price in USDC per JUP", async () => {
    const rec = recording("whirlpool-4ui9.json");
    const rpcFetch: RpcFetch = async () => ({ status: 200, text: async () => JSON.stringify(rec.body) });
    const w = await getWhirlpoolState({ pool: ORCA_JUP_USDC, fetch: rpcFetch });
    assert.equal(w.tickSpacing, 4);
    assert.equal(w.feeRate, 0.0004);
    assert.equal(w.mintA, ORCA_JUP_USDC.base.mint);
    assert.equal(w.mintB, ORCA_JUP_USDC.quote.mint);
    // JUP traded near $0.20 on 2026-12-09: the pool's decimals, not SOL's, put the price there.
    assert.ok(w.price > 0.1 && w.price < 0.4, `price ${w.price}`);
    assert.equal(w.liquidity, Number(BigInt(w.liquidityRaw)) / 1e6);
    // Read with SOL/USDC's 9/6 the same account would be a thousand times off.
    const wrong = readWhirlpool(rec.body, ORCA_JUP_USDC.address, rec.recordedAt);
    assert.ok(Math.abs(wrong.price / w.price - 1000) < 1e-6);
  });
});

describe("scoring a JUP/USDC vault (DES-991)", () => {
  const recs = ["pool-ohlcv-15m-jup.json", "simple-price-jup.json", "jitosol-sol-30d.json"].map((f) => recording(f));
  const wp = recording("whirlpool-4ui9.json");
  const prices = recording("simple-price-jup.json").body as PriceBody;
  const rpcFetch: RpcFetch = async () => ({ status: 200, text: async () => JSON.stringify(wp.body) });

  async function context() {
    const t = testClient(
      recs.map((r) => routeFor(r)),
      recs[0]?.recordedAt ?? "",
    );
    return { t, ctx: await loadScoringContext(t.client, { pool: ORCA_JUP_USDC, days: 10, rpcFetch }) };
  }

  it("takes JUP's price as the reference and SOL's for the network fees, in one price call", async () => {
    const { t, ctx } = await context();
    const jup = prices[COIN_IDS.jup]?.usd ?? 0;
    const sol = prices[COIN_IDS.sol]?.usd ?? 0;
    assert.ok(jup > 0 && sol > 0);
    assert.equal(ctx.pool, ORCA_JUP_USDC);
    assert.equal(ctx.reference.data.coinId, COIN_IDS.jup);
    assert.equal(ctx.reference.data.price, jup);
    assert.equal(ctx.market.reference, jup);
    assert.equal(ctx.solPriceUsd, sol);
    assert.equal(ctx.params.networkCostUsd, 0.00002 * sol);
    assert.deepEqual(ctx.params.decimals, JUP_DECIMALS);
    const priceCalls = t.calls.filter((c) => new URL(c.url).pathname.endsWith("/simple/price"));
    assert.equal(priceCalls.length, 1);
    assert.equal(new URL(priceCalls[0]?.url ?? "").searchParams.get("ids"), `${COIN_IDS.jup},${COIN_IDS.sol}`);
    // The candles are the JUP pool's, priced in USDC per JUP like the Whirlpool.
    assert.ok(Math.abs(ctx.market.stats.lastPrice / ctx.whirlpool.price - 1) < 0.02);
    assert.ok(ctx.ohlcv.data.candles.length > 900);
  });

  it("places the range rows on JUP's ticks: each edge is its tick's price, aligned to our spacing", async () => {
    const { ctx } = await context();
    const P = ctx.market.stats.lastPrice;
    const vault = {
      price: P,
      range: { lower: P * 0.95, upper: P * 1.05 },
      lp: { amountA: 2_500, amountB: 500 },
      idle: { amountA: 0, amountB: 0 },
    };
    const t = moveEconomicsOf(ctx, vault).data;
    const [hold, ...moves] = t.rows;
    assert.ok(hold);
    assert.equal(hold.tickLower, Math.round(priceToTick(vault.range.lower, JUP_DECIMALS)));
    assert.ok(moves.length >= 2);
    for (const r of moves) {
      assert.ok(r.tickLower % 64 === 0, `${r.id}: tick ${r.tickLower}`);
      assert.ok(Math.abs(r.lower / tickToPrice(r.tickLower, JUP_DECIMALS) - 1) < 1e-12, r.id);
      assert.ok(r.lower < P && P < r.upper, `${r.id}: ${r.lower} < ${P} < ${r.upper}`);
    }
    // With SOL's 9/6 the ticks would sit about 69,000 lower: a range for a different price entirely.
    assert.ok(priceToTick(P, JUP_DECIMALS) - priceToTick(P) > 69_000);
    assert.match(t.note, /JUP\/USDC/);
  });
});

describe("SOL-only scores on a JUP/USDC context (DES-991)", () => {
  it("lst_economics refuses: idle JUP is not SOL to stake", async () => {
    const recs = ["pool-ohlcv-15m-jup.json", "simple-price-jup.json", "jitosol-sol-30d.json"].map((f) => recording(f));
    const wp = recording("whirlpool-4ui9.json");
    const rpcFetch: RpcFetch = async () => ({ status: 200, text: async () => JSON.stringify(wp.body) });
    const t = testClient(
      recs.map((r) => routeFor(r)),
      recs[0]?.recordedAt ?? "",
    );
    const ctx = await loadScoringContext(t.client, { pool: ORCA_JUP_USDC, days: 10, rpcFetch });
    const P = ctx.market.stats.lastPrice;
    const vault = {
      price: P,
      range: { lower: P * 0.95, upper: P * 1.05 },
      lp: { amountA: 2_500, amountB: 500 },
      idle: { amountA: 300, amountB: 0 },
      jitoSolHeld: 0,
      needSol: 0,
    };
    assert.throws(() => lstEconomicsOf(ctx, vault, null), /lst_economics is for SOL pools: JUP \/ USDC holds JUP/);
  });
});

describe("outside signals per coin (DES-991)", () => {
  const deriv = recording("derivatives-sol-jup.json");
  const tickers = readDerivatives(deriv.body);

  it("one answer for SOL and JUP splits into each coin's own markets", async () => {
    const { client } = testClient([routeFor(deriv)], deriv.recordedAt);
    const both = await getDerivatives(client, { coinIds: [COIN_IDS.sol, COIN_IDS.jup] });
    const sol = summaryForCoin(both.data, COIN_IDS.sol);
    const jup = summaryForCoin(both.data, COIN_IDS.jup);
    assert.ok(sol.tickers.length > 0 && jup.tickers.length > 0);
    assert.ok(sol.tickers.every((t) => t.coinId === COIN_IDS.sol));
    assert.ok(jup.tickers.every((t) => t.coinId === COIN_IDS.jup));
    assert.equal(sol.tickers.length + jup.tickers.length, both.data.tickers.length);
    assert.ok(Math.abs(sol.openInterestUsd + jup.openInterestUsd - both.data.openInterestUsd) < 1e-6);
    // JUP's open interest is a small fraction of SOL's: in one history a venue's JUP market would read as a jump.
    assert.ok(jup.openInterestUsd < sol.openInterestUsd / 10);
  });

  it("a JUP vault's watcher asks for JUP perps and reads the JUP pool's candles", async () => {
    const ohlcv = recording("pool-ohlcv-1m-jup.json");
    const page = ohlcv.body as { data: { attributes: { ohlcv_list: number[][] } } };
    const empty = { ...page, data: { ...page.data, attributes: { ...page.data.attributes, ohlcv_list: [] } } };
    const candlesRoute = routeFor(ohlcv);
    const newest = Math.max(...page.data.attributes.ohlcv_list.map((c) => c[0] ?? 0));
    const { client, calls } = testClient(
      [
        routeFor(deriv),
        { match: (u) => candlesRoute.match(u) && !u.searchParams.has("before_timestamp"), body: ohlcv.body },
        { match: (u) => candlesRoute.match(u), body: empty },
      ],
      new Date((newest + 120) * 1000).toISOString(),
    );
    const store = new MemorySampleStore();
    const out = await new SignalWatcher(client, store, { pool: ORCA_JUP_USDC }).check();
    assert.equal(out.data.coinId, COIN_IDS.jup);
    const derivCall = calls.find((c) => new URL(c.url).pathname.endsWith("/derivatives"));
    assert.equal(new URL(derivCall?.url ?? "").searchParams.get("coin_ids"), COIN_IDS.jup);
    const jupOi = tickers
      .filter((t) => t.coinId === COIN_IDS.jup)
      .reduce((sum, t) => sum + (t.openInterestUsd ?? 0), 0);
    assert.ok(Math.abs(out.data.openInterestUsd - jupOi) < 1e-6);
    const [sample] = await store.load();
    assert.ok(sample && Object.keys(sample.markets).length > 0);
    assert.ok(calls.some((c) => c.url.includes(ORCA_JUP_USDC.address)));
    assert.ok(out.data.volatility !== null);
  });

  it("each coin has its own samples file; SOL keeps the original one", () => {
    assert.equal(samplesFileFor(COIN_IDS.sol), DEFAULT_SAMPLES_FILE);
    assert.equal(
      samplesFileFor(COIN_IDS.jup),
      join(DEFAULT_SAMPLES_FILE, "..", "derivatives-samples-jupiter-exchange-solana.jsonl"),
    );
    assert.equal(samplesFileFor(COIN_IDS.jup, "/x/s.jsonl"), "/x/s-jupiter-exchange-solana.jsonl");
    assert.equal(samplesFileFor(COIN_IDS.sol, "/x/s.jsonl"), "/x/s.jsonl");
    assert.throws(() => samplesFileFor("../etc/passwd"), /not a CoinGecko id/);
    assert.throws(() => samplesFileFor("JUP"), /not a CoinGecko id/);
  });
});
