import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, type FetchLike } from "./client.ts";
import { type CoinGeckoConfig, keylessConfig } from "./config.ts";

/** Offline test kit: recorded CoinGecko responses served by a fake fetch, a fixed clock and no waiting. */

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

export interface Recording {
  url: string;
  recordedAt: string;
  body: unknown;
}

export function recording(file: string): Recording {
  return JSON.parse(readFileSync(join(fixtures, file), "utf8")) as Recording;
}

export interface Route {
  /** Matches a request URL. */
  match: (url: URL) => boolean;
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface FakeFetch {
  fetch: FetchLike;
  /** Every request made, in order. */
  calls: Array<{ url: string; headers: Record<string, string> }>;
}

/** A fetch that answers from `routes` (first match wins; a route with `once` style can be listed twice). */
export function fakeFetch(routes: Route[]): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const u = new URL(url);
    const route = routes.find((r) => r.match(u));
    if (route === undefined) throw new Error(`no recorded response for ${url}`);
    const headers = new Map(Object.entries(route.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const text = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
    return {
      status: route.status ?? 200,
      headers: { get: (n) => headers.get(n.toLowerCase()) ?? null },
      text: async () => text,
    };
  };
  return { fetch, calls };
}

/** Routes a recording by its path (query ignored unless `exactQuery`). */
export function routeFor(rec: Recording, exactQuery = false): Route {
  const want = new URL(rec.url);
  return {
    match: (u) => u.pathname === want.pathname && (!exactQuery || u.search === want.search),
    body: rec.body,
  };
}

export interface TestClient {
  client: CoinGeckoClient;
  calls: FakeFetch["calls"];
  clock: { ms: number };
  sleeps: number[];
}

/** A client on a fake fetch whose clock starts at `startIso` and only moves when the test moves it. */
export function testClient(routes: Route[], startIso: string, config: CoinGeckoConfig = keylessConfig()): TestClient {
  const { fetch, calls } = fakeFetch(routes);
  const clock = { ms: Date.parse(startIso) };
  const sleeps: number[] = [];
  const client = new CoinGeckoClient({
    config,
    fetch,
    now: () => clock.ms,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    minIntervalMs: 0,
  });
  return { client, calls, clock, sleeps };
}
