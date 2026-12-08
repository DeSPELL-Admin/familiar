import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analystConfig } from "./config.ts";
import { getDerivatives } from "./derivatives.ts";
import { getLstRatio, logSlopePerDay } from "./lst.ts";
import { getPoolOhlcv } from "./ohlcv.ts";
import { COIN_IDS, ORCA_SOL_USDC, USDC_MINT, WSOL_MINT } from "./pools.ts";
import { getSimplePrices, priceChip } from "./price.ts";
import { type Recording, recording, routeFor, testClient } from "./test-helpers.ts";
import { getTokenInfo } from "./token-info.ts";
import { getPoolTrades, KEYLESS_TRADES_NOTE } from "./trades.ts";

/** Tests run on responses recorded from the live keyless API on 2026-12-08 (scripts/record.ts); no network. */

/** The recorded body read as the shape a test expects (the recordings are CoinGecko's own JSON). */
function bodyOf<T>(rec: Recording): T {
  return rec.body as T;
}

type TradesBody = { data: Array<{ attributes: Record<string, string> }> };
type OhlcvBody = { data: { attributes: { ohlcv_list: number[][] } }; meta: unknown };
type PriceBody = { solana: { usd: number; last_updated_at: number } };
type TokenBody = { data: { attributes: Record<string, unknown> } };

describe("pool trades (coingecko.pool_trades)", () => {
  const rec = recording("pool-trades.json");

  it("reads the keyless page: SOL/USDC trades, oldest first, with side, amounts and price", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getPoolTrades(t.client);
    const { trades } = r.data;
    assert.equal(r.tool, "coingecko.pool_trades");
    assert.equal(r.source, "mainnet-data");
    assert.equal(trades.length, 300);
    for (let i = 1; i < trades.length; i += 1) {
      assert.ok((trades[i]?.atSec ?? 0) >= (trades[i - 1]?.atSec ?? 0));
    }
    for (const trade of trades) {
      assert.ok(trade.baseAmount > 0 && trade.quoteAmount > 0);
      assert.ok(trade.price > 20 && trade.price < 200, `price ${trade.price}`);
      assert.ok(trade.kind === "buy" || trade.kind === "sell");
    }
    const raw = bodyOf<TradesBody>(rec).data.find((d) => d.attributes.kind === "sell")?.attributes;
    assert.ok(raw !== undefined);
    const sell = trades.find((x) => x.txHash === raw.tx_hash && x.kind === "sell");
    assert.ok(sell !== undefined);
    assert.equal(raw.from_token_address, WSOL_MINT);
    assert.equal(sell.baseAmount, Number(raw.from_token_amount));
    assert.equal(sell.quoteAmount, Number(raw.to_token_amount));
    assert.ok(t.calls[0]?.url.includes("api.geckoterminal.com/api/v2/networks/solana/pools/"));
  });

  it("says the keyless window is incomplete: 300 trades is minutes of Orca SOL/USDC, not a day", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const { coverage } = (await getPoolTrades(t.client, { days: 1 })).data;
    assert.equal(coverage.complete, false);
    assert.equal(coverage.note, KEYLESS_TRADES_NOTE);
    assert.ok(coverage.from !== null && coverage.to !== null);
    const minutes = (Date.parse(coverage.to) - Date.parse(coverage.from)) / 60_000;
    assert.ok(minutes < 60, `covers ${minutes} minutes`);
  });

  it("on Analyst pages the 30-day range endpoint by cursor and drops repeats", async () => {
    const data = bodyOf<TradesBody>(rec).data;
    const pageOne = { data: data.slice(0, 160), meta: { next_cursor: "page-2" } };
    const pageTwo = { data: data.slice(150), meta: { next_cursor: null } };
    const t = testClient(
      [
        {
          match: (u) => u.pathname.endsWith("/trades/range") && u.searchParams.get("cursor") === "page-2",
          body: pageTwo,
        },
        { match: (u) => u.pathname.endsWith("/trades/range"), body: pageOne },
      ],
      rec.recordedAt,
      analystConfig("test-key-not-real"),
    );
    const r = await getPoolTrades(t.client, { days: 30 });
    assert.equal(t.calls.length, 2);
    const firstUrl = new URL(t.calls[0]?.url ?? "");
    assert.equal(firstUrl.host, "pro-api.coingecko.com");
    assert.equal(firstUrl.pathname, `/api/v3/onchain/networks/solana/pools/${ORCA_SOL_USDC.address}/trades/range`);
    assert.equal(firstUrl.searchParams.get("per_page"), "300");
    assert.equal(firstUrl.searchParams.get("from"), "2026-11-08T10:39");
    assert.equal(firstUrl.searchParams.get("to"), "2026-12-08T10:39");
    assert.equal(r.data.trades.length, 300);
    assert.equal(r.data.coverage.complete, true);
    assert.equal(r.plan, "analyst");
  });

  it("rejects a window over 30 days", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    await assert.rejects(getPoolTrades(t.client, { days: 31 }), RangeError);
  });
});

describe("pool OHLCV (coingecko.pool_ohlcv)", () => {
  const rec = recording("pool-ohlcv-15m.json");
  const list = bodyOf<OhlcvBody>(rec).data.attributes.ohlcv_list;
  const STEP = 900;

  /** The recorded page moved back by `pages` × 1000 candles: stands in for older pages. */
  function olderPage(pages: number, count = 1000) {
    return {
      data: {
        attributes: {
          ohlcv_list: list.slice(0, count).map(([t, ...rest]) => [(t ?? 0) - pages * 1000 * STEP, ...rest]),
        },
      },
      meta: bodyOf<OhlcvBody>(rec).meta,
    };
  }

  it("reads one page of 15-minute candles oldest first", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getPoolOhlcv(t.client);
    const { candles } = r.data;
    assert.equal(r.tool, "coingecko.pool_ohlcv");
    assert.equal(candles.length, 1000);
    assert.equal(candles[0]?.t, list.at(-1)?.[0]);
    assert.equal(candles.at(-1)?.t, list[0]?.[0]);
    assert.ok(candles.every((c) => c.low <= c.open && c.open <= c.high && c.low <= c.close && c.close <= c.high));
    const q = new URL(t.calls[0]?.url ?? "").searchParams;
    assert.equal(q.get("aggregate"), "15");
    assert.equal(q.get("limit"), "1000");
  });

  it("pages back with before_timestamp = oldest - 1 until 30 days are covered", async () => {
    const oldestFirst = list.at(-1)?.[0] ?? 0;
    const t = testClient(
      [
        { match: (u) => u.searchParams.get("before_timestamp") === String(oldestFirst - 1), body: olderPage(1) },
        {
          match: (u) => u.searchParams.get("before_timestamp") === String(oldestFirst - 1000 * STEP - 1),
          body: olderPage(2),
        },
        routeFor(rec),
      ],
      rec.recordedAt,
    );
    const r = await getPoolOhlcv(t.client, { days: 30 });
    assert.equal(t.calls.length, 3);
    const { candles, coverage } = r.data;
    assert.equal(coverage.complete, true);
    assert.equal(new Set(candles.map((c) => c.t)).size, candles.length);
    const endSec = Math.floor(Date.parse(rec.recordedAt) / 1000);
    assert.ok((candles[0]?.t ?? 0) + STEP > endSec - 30 * 86_400);
    assert.ok(candles.length >= 2_870 && candles.length <= 2_881, `${candles.length} candles`);
  });

  it("stops and says so when the API has no older candles", async () => {
    const oldestFirst = list.at(-1)?.[0] ?? 0;
    const t = testClient(
      [
        { match: (u) => u.searchParams.get("before_timestamp") === String(oldestFirst - 1), body: olderPage(1, 200) },
        routeFor(rec),
      ],
      rec.recordedAt,
    );
    const { coverage } = (await getPoolOhlcv(t.client, { days: 30 })).data;
    assert.equal(t.calls.length, 2);
    assert.equal(coverage.complete, true);
    assert.match(coverage.note ?? "", /no older candles/);
  });

  it("refuses an aggregate the API does not offer", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    await assert.rejects(getPoolOhlcv(t.client, { timeframe: "hour", aggregate: 15 }), RangeError);
  });
});

describe("derivatives (coingecko.derivatives)", () => {
  const rec = recording("derivatives-sol.json");

  it("reads SOL perps on Solana venues with open interest and funding, and sums them", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getDerivatives(t.client);
    const { tickers } = r.data;
    assert.equal(r.tool, "coingecko.derivatives");
    assert.ok(tickers.length >= 1);
    const hl = tickers.find((x) => x.exchangeId === "hyperliquid");
    assert.ok(hl !== undefined);
    assert.ok((hl.openInterestUsd ?? 0) > 1_000_000);
    assert.equal(typeof hl.fundingRatePct, "number");
    const sum = tickers.reduce((s, x) => s + (x.openInterestUsd ?? 0), 0);
    assert.ok(Math.abs(r.data.openInterestUsd - sum) < 1e-6);
    assert.ok(r.data.fundingRatePct !== null);
    const q = new URL(t.calls[0]?.url ?? "").searchParams;
    assert.equal(q.get("coin_ids"), COIN_IDS.sol);
    assert.equal(q.get("contract_type"), "perpetual");
  });

  it("lists venues that returned nothing (no trade in 24 h)", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getDerivatives(t.client);
    const present = new Set(r.data.tickers.map((x) => x.exchangeId));
    for (const id of r.data.missing) assert.ok(!present.has(id));
  });
});

describe("token info (coingecko.token_info)", () => {
  it("reads SOL as safe: no mint or freeze authority, verified, high GT score", async () => {
    const rec = recording("token-info-sol.json");
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getTokenInfo(t.client, WSOL_MINT);
    assert.equal(r.tool, "coingecko.token_info");
    assert.equal(r.data.mintAuthority, "no");
    assert.equal(r.data.freezeAuthority, "no");
    assert.equal(r.data.gtVerified, true);
    assert.ok((r.data.gtScore ?? 0) > 50);
    assert.equal(r.data.decimals, 9);
    assert.equal(r.data.untrusted.symbol, "SOL");
  });

  it("reads USDC's live mint and freeze authorities as 'yes'", async () => {
    const rec = recording("token-info-usdc.json");
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getTokenInfo(t.client, USDC_MINT);
    assert.equal(r.data.mintAuthority, "yes");
    assert.equal(r.data.freezeAuthority, "yes");
  });

  it("treats a missing or odd authority value as unknown, not safe", async () => {
    const rec = recording("token-info-jup.json");
    const body = structuredClone(bodyOf<TokenBody>(rec));
    body.data.attributes.mint_authority = null;
    body.data.attributes.freeze_authority = "maybe";
    body.data.attributes.is_honeypot = true;
    const t = testClient([{ match: () => true, body }], rec.recordedAt);
    const r = await getTokenInfo(t.client, "anything");
    assert.equal(r.data.mintAuthority, "unknown");
    assert.equal(r.data.freezeAuthority, "unknown");
    assert.equal(r.data.isHoneypot, "yes");
  });
});

describe("simple price (coingecko.simple_price)", () => {
  const rec = recording("simple-price.json");

  it("reads prices with CoinGecko's own update time, for the reference chip", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getSimplePrices(t.client, { ids: [COIN_IDS.sol, COIN_IDS.jitoSol] });
    const sol = r.data[COIN_IDS.sol];
    assert.ok(sol !== undefined);
    const raw = bodyOf<PriceBody>(rec).solana;
    assert.equal(sol.price, raw.usd);
    assert.equal(sol.priceAt, new Date(raw.last_updated_at * 1000).toISOString());
    const chip = priceChip(sol, Date.parse(sol.priceAt) + 12_000);
    assert.equal(chip.label, "CoinGecko ref · 12s ago");
    assert.ok(r.data[COIN_IDS.jitoSol] !== undefined);
  });
});

describe("JitoSOL/SOL ratio (coingecko.market_chart)", () => {
  const rec = recording("jitosol-sol-30d.json");

  it("reads 30 days of hourly ratios and annualises the trend, not the noisy end points", async () => {
    const t = testClient([routeFor(rec)], rec.recordedAt);
    const r = await getLstRatio(t.client);
    const d = r.data;
    assert.equal(r.tool, "coingecko.market_chart");
    assert.ok(d.points.length > 600);
    assert.ok(d.spanDays > 29 && d.spanDays < 31);
    assert.ok(d.last.ratio > 1);
    // Recorded 2026-12-08: the last hour sat below the first, so the end points give a negative yield; the fit does not.
    assert.ok(d.endpointApy < 0);
    assert.ok(d.apy > 0.01 && d.apy < 0.15, `apy ${d.apy}`);
    assert.equal(new URL(t.calls[0]?.url ?? "").searchParams.get("vs_currency"), "sol");
  });

  it("fits the slope of a clean exponential exactly", () => {
    const daily = Math.log(1.0002);
    const points = Array.from({ length: 31 }, (_, i) => ({ t: i * 86_400, ratio: 1.07 * Math.exp(daily * i) }));
    assert.ok(Math.abs(logSlopePerDay(points) - daily) < 1e-12);
  });
});
