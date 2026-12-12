import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CoinGeckoClient, CoinGeckoError, QUOTA_PAUSE_MS } from "./client.ts";
import { analystConfig, configFromEnv, demoConfig, keylessConfig } from "./config.ts";
import { getSimplePrice } from "./price.ts";
import { ageSec, formatAge, referenceChip } from "./sourced.ts";
import { fakeFetch, recording, routeFor, testClient } from "./test-helpers.ts";

const NOW = "2026-12-08T10:40:00.000Z";
const price = recording("simple-price.json");
const FAKE_KEY = "test-key-not-real";

describe("config", () => {
  it("runs keyless without a key, whatever the plan says", () => {
    assert.equal(configFromEnv({}).plan, "keyless");
    assert.equal(configFromEnv({ COINGECKO_PLAN: "analyst" }).plan, "keyless");
    assert.equal(configFromEnv({ COINGECKO_API_KEY: "  " }).plan, "keyless");
  });

  it("takes a key with no plan as Analyst, and COINGECKO_PLAN=demo as Demo", () => {
    assert.equal(configFromEnv({ COINGECKO_API_KEY: FAKE_KEY }).plan, "analyst");
    assert.equal(configFromEnv({ COINGECKO_API_KEY: FAKE_KEY, COINGECKO_PLAN: "Pro" }).plan, "analyst");
    assert.equal(configFromEnv({ COINGECKO_API_KEY: FAKE_KEY, COINGECKO_PLAN: "demo" }).plan, "demo");
    assert.throws(() => configFromEnv({ COINGECKO_API_KEY: FAKE_KEY, COINGECKO_PLAN: "gold" }), /COINGECKO_PLAN/);
  });

  it("uses each plan's documented root URL and key header", () => {
    const keyless = new CoinGeckoClient({ config: keylessConfig() });
    assert.equal(keyless.url("core", "/ping"), "https://api.coingecko.com/api/v3/ping");
    assert.equal(keyless.url("onchain", "/networks"), "https://api.geckoterminal.com/api/v2/networks");

    const demo = demoConfig(FAKE_KEY);
    assert.equal(
      new CoinGeckoClient({ config: demo }).url("onchain", "/networks"),
      "https://api.coingecko.com/api/v3/onchain/networks",
    );
    assert.equal(demo.headers["x-cg-demo-api-key"], FAKE_KEY);

    const pro = analystConfig(FAKE_KEY);
    assert.equal(
      new CoinGeckoClient({ config: pro }).url("core", "/ping"),
      "https://pro-api.coingecko.com/api/v3/ping",
    );
    assert.equal(pro.headers["x-cg-pro-api-key"], FAKE_KEY);
  });

  it("sends the key in a header and never in the URL", async () => {
    const t = testClient([routeFor(price)], NOW, analystConfig(FAKE_KEY));
    await getSimplePrice(t.client);
    assert.equal(t.calls.length, 1);
    const call = t.calls[0];
    assert.ok(call !== undefined);
    assert.ok(!call.url.includes(FAKE_KEY));
    assert.equal(call.headers["x-cg-pro-api-key"], FAKE_KEY);
  });

  it("sorts query keys and drops undefined ones, so equal requests share a cache entry", () => {
    const c = new CoinGeckoClient({ config: keylessConfig() });
    assert.equal(c.url("core", "/x", { b: 2, a: "1", skip: undefined }), "https://api.coingecko.com/api/v3/x?a=1&b=2");
  });
});

describe("cache", () => {
  it("answers a repeat within the TTL from the cache, keeping the first fetch time", async () => {
    const t = testClient([routeFor(price)], NOW);
    const first = await getSimplePrice(t.client);
    t.clock.ms += 10_000;
    const second = await getSimplePrice(t.client);
    assert.equal(t.calls.length, 1);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.fetchedAt, first.fetchedAt);
    assert.deepEqual(t.client.stats, { hits: 1, misses: 1, requests: 1 });
  });

  it("fetches again once the TTL has passed", async () => {
    const t = testClient([routeFor(price)], NOW);
    await getSimplePrice(t.client);
    t.clock.ms += 16_000;
    const again = await getSimplePrice(t.client);
    assert.equal(t.calls.length, 2);
    assert.equal(again.fetchedAt, new Date(Date.parse(NOW) + 16_000).toISOString());
  });

  it("shares one request between calls made at the same time", async () => {
    const t = testClient([routeFor(price)], NOW);
    const [a, b] = await Promise.all([getSimplePrice(t.client), getSimplePrice(t.client)]);
    assert.equal(t.calls.length, 1);
    assert.equal(a.data.price, b.data.price);
  });
});

describe("requests", () => {
  it("retries a 429 after the Retry-After it was given", async () => {
    let n = 0;
    const t = testClient(
      [
        { match: () => n++ === 0, status: 429, headers: { "Retry-After": "7" }, body: { status: { error_code: 429 } } },
        routeFor(price),
      ],
      NOW,
    );
    const result = await getSimplePrice(t.client);
    assert.equal(t.calls.length, 2);
    assert.deepEqual(t.sleeps, [7_000]);
    assert.ok(result.data.price > 0);
  });

  it("raises CoinGecko's error code, e.g. 10005 when the plan does not include an endpoint", async () => {
    const t = testClient(
      [
        {
          match: () => true,
          status: 401,
          body: { status: { error_code: 10005, error_message: "You need a paid plan" } },
        },
      ],
      NOW,
    );
    await assert.rejects(getSimplePrice(t.client), (error: unknown) => {
      assert.ok(error instanceof CoinGeckoError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 10005);
      assert.match(error.message, /paid plan/);
      return true;
    });
    assert.equal(t.calls.length, 1, "a 4xx other than 429 is not retried");
  });

  it("gives up after the retries and reports the status", async () => {
    const t = testClient([{ match: () => true, status: 503, body: "<html>down</html>" }], NOW);
    await assert.rejects(getSimplePrice(t.client), /CoinGecko 503/);
    assert.equal(t.calls.length, 4);
  });

  it("spaces requests to one host by the plan's interval", async () => {
    const clock = { ms: Date.parse(NOW) };
    const sleeps: number[] = [];
    const { fetch } = fakeFetch([{ match: () => true, body: { solana: { usd: 1 } } }]);
    const client = new CoinGeckoClient({
      config: keylessConfig(),
      fetch,
      now: () => clock.ms,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.ms += ms;
      },
    });
    await client.get("core", "/simple/price", { ids: "a" }, 0);
    await client.get("core", "/simple/price", { ids: "b" }, 0);
    assert.deepEqual(sleeps, [keylessConfig().minIntervalMs]);
  });
});

describe("sourced envelope and chip", () => {
  it("tags every value as mainnet data with the tool and fetch time", async () => {
    const t = testClient([routeFor(price)], NOW);
    const r = await getSimplePrice(t.client);
    assert.equal(r.source, "mainnet-data");
    assert.equal(r.provider, "coingecko");
    assert.equal(r.tool, "coingecko.simple_price");
    assert.equal(r.plan, "keyless");
    assert.equal(r.fetchedAt, NOW);
  });

  it("formats ages and the reference chip like the screens", () => {
    const at = "2026-12-08T10:00:00Z";
    const ms = Date.parse(at);
    assert.equal(ageSec(at, ms + 12_400), 12);
    assert.equal(ageSec("not a time", ms), null);
    assert.equal(formatAge(12), "12s");
    assert.equal(formatAge(185), "3m");
    assert.equal(formatAge(7_300), "2h");
    assert.equal(referenceChip(at, ms + 12_000).label, "CoinGecko ref · 12s ago");
    const stale = referenceChip(at, ms + 180_000);
    assert.equal(stale.label, "CoinGecko stale · 3m");
    assert.equal(stale.stale, true);
    assert.equal(referenceChip("x", ms).stale, true);
  });
});

describe("rate limit backoff", () => {
  it("waits 10 s, then 20 s, on a 429 that names no Retry-After", async () => {
    let n = 0;
    const price = recording("simple-price.json");
    const t = testClient(
      [{ match: () => n++ < 2, status: 429, body: { status: { error_code: 429 } } }, routeFor(price)],
      NOW,
    );
    await getSimplePrice(t.client);
    assert.deepEqual(t.sleeps, [10_000, 20_000]);
  });
});

describe("host lane", () => {
  it("holds the host while a request waits out a 429, so the next request goes after it", async () => {
    let aCalls = 0;
    const t = testClient(
      [
        {
          match: (u) => u.searchParams.get("ids") === "a" && aCalls++ === 0,
          status: 429,
          body: { status: { error_code: 429 } },
        },
        { match: () => true, body: { a: { usd: 1 }, b: { usd: 2 } } },
      ],
      NOW,
    );
    await Promise.all([
      t.client.get("core", "/simple/price", { ids: "a" }, 0),
      t.client.get("core", "/simple/price", { ids: "b" }, 0),
    ]);
    assert.deepEqual(
      t.calls.map((c) => new URL(c.url).searchParams.get("ids")),
      ["a", "a", "b"],
    );
  });

  it("calls the global fetch with the global object as this", async () => {
    const original = globalThis.fetch;
    let self: unknown;
    globalThis.fetch = function (this: unknown) {
      self = this;
      return Promise.resolve(new Response(JSON.stringify({ solana: { usd: 1 } }), { status: 200 }));
    } as typeof fetch;
    try {
      const client = new CoinGeckoClient({ config: keylessConfig(), minIntervalMs: 0 });
      await client.get("core", "/simple/price", { ids: "solana" }, 0);
      assert.equal(self, globalThis);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("monthly call limit (DES-1072)", () => {
  const spent = {
    status: 429,
    body: { status: { error_code: 10006, error_message: "You've reached 10,000 calls limit." } },
  };
  const ids = (t: { calls: { url: string }[] }) => t.calls.map((c) => new URL(c.url).searchParams.get("ids"));

  it("does not retry a 10006 and fails every call at once for the pause, then asks again", async () => {
    let limited = true;
    const t = testClient(
      [
        { match: () => limited, ...spent },
        { match: () => true, body: { a: { usd: 1 } } },
      ],
      NOW,
    );
    await assert.rejects(t.client.get("core", "/simple/price", { ids: "a" }, 0), (error: unknown) => {
      assert.ok(error instanceof CoinGeckoError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 10006);
      assert.match(error.message, /10,000 calls limit/);
      return true;
    });
    assert.equal(t.calls.length, 1, "a used-up key is not retried");
    assert.deepEqual(t.sleeps, [], "and nothing waits");

    t.clock.ms += QUOTA_PAUSE_MS - 1;
    await assert.rejects(t.client.get("core", "/simple/price", { ids: "b" }, 0), (error: unknown) => {
      assert.ok(error instanceof CoinGeckoError);
      assert.equal(error.code, 10006);
      assert.match(error.message, /10,000 calls limit\. \(not asked again until /);
      assert.match(error.url, /ids=b/);
      return true;
    });
    assert.equal(t.calls.length, 1, "inside the pause no call goes out");

    limited = false;
    t.clock.ms += 1;
    await t.client.get("core", "/simple/price", { ids: "a" }, 0);
    assert.deepEqual(ids(t), ["a", "a"], "after the pause it asks again");
  });

  it("fails the requests waiting in the host's lane behind the 10006 without sending them", async () => {
    // A Demo key's core and onchain calls go to one host, as on the VM.
    const t = testClient([{ match: () => true, ...spent }], NOW, demoConfig(FAKE_KEY));
    const results = await Promise.allSettled([
      t.client.get("core", "/simple/price", { ids: "a" }, 0),
      t.client.get("core", "/simple/price", { ids: "b" }, 0),
      t.client.get("onchain", "/networks/solana/pools/x", {}, 0),
    ]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["rejected", "rejected", "rejected"],
    );
    assert.equal(t.calls.length, 1);
  });

  it("still answers from the cache while the key is spent", async () => {
    let limited = false;
    const t = testClient([{ match: () => limited, ...spent }, routeFor(price)], NOW);
    const first = await getSimplePrice(t.client);
    limited = true;
    await assert.rejects(t.client.get("core", "/simple/price", { ids: "other" }, 0), /10006/);
    const again = await getSimplePrice(t.client);
    assert.equal(again.cached, true);
    assert.equal(again.data.price, first.data.price);
  });

  it("keeps retrying a per-minute 429 and a 5xx as before", async () => {
    let n = 0;
    const t = testClient(
      [
        { match: () => n++ === 0, status: 429, body: { status: { error_code: 429 } } },
        { match: () => n++ === 2, status: 502, body: "bad gateway" },
        routeFor(price),
      ],
      NOW,
    );
    await getSimplePrice(t.client);
    assert.deepEqual(t.sleeps, [10_000, 2_000]);
  });
});
