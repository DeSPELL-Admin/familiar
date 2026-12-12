import { type CoinGeckoConfig, configFromEnv } from "./config.ts";
import type { CoinGeckoTool, Sourced } from "./sourced.ts";
import { MAINNET_DATA } from "./sourced.ts";

/**
 * The one HTTP client every CoinGecko call goes through: base URL and key header by plan, a TTL cache so repeated
 * meetings do not spend calls, one request at a time per host with a minimum gap, and retries on 429 and 5xx. A key out
 * of calls for the month (429 code 10006) is not retried: every call fails at once for `quotaPauseMs` (DES-1072).
 */

export type ApiKind = "core" | "onchain";
export type Query = Readonly<Record<string, string | number | boolean | undefined>>;
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface ClientOptions {
  config?: CoinGeckoConfig;
  fetch?: FetchLike;
  /** Clock in ms; tests pass a fixed one. */
  now?: () => number;
  /** Waits between requests and before retries; tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
  /** Overrides the plan's gap between requests to one host. */
  minIntervalMs?: number;
  /** Retries after a 429 or 5xx. Default 3. */
  maxRetries?: number;
  /** Per-request timeout. Default 20 s. */
  timeoutMs?: number;
  /** Most entries the cache keeps before dropping the oldest. Default 500. */
  maxCacheEntries?: number;
  /** After CoinGecko says the key's calls are used up (code 10006), how long every call fails without asking. */
  quotaPauseMs?: number;
}

/** CoinGecko's code when the key has used up its calls (the Demo plan's monthly 10,000): waiting minutes won't help. */
export const QUOTA_SPENT_CODE = 10006;
/** The default `quotaPauseMs`: about six calls an hour to find out whether the limit was lifted (new month, new key). */
export const QUOTA_PAUSE_MS = 600_000;

/** A failed CoinGecko request. `code` is CoinGecko's own error code (e.g. 10005 plan restricted) when it sent one. */
export class CoinGeckoError extends Error {
  readonly status: number;
  readonly code: number | null;
  readonly url: string;
  constructor(message: string, status: number, code: number | null, url: string) {
    super(message);
    this.name = "CoinGeckoError";
    this.status = status;
    this.code = code;
    this.url = url;
  }
}

/** A response that does not have the shape we read. */
export class CoinGeckoShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoinGeckoShapeError";
  }
}

interface CacheEntry {
  body: unknown;
  fetchedAtMs: number;
  expiresAtMs: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  requests: number;
}

export interface Fetched {
  body: unknown;
  fetchedAt: string;
  cached: boolean;
}

export class CoinGeckoClient {
  readonly config: CoinGeckoConfig;
  private readonly fetchImpl: FetchLike;
  /** The client's clock in ms. */
  readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly maxCacheEntries: number;
  private readonly quotaPauseMs: number;
  /** Set by a 10006 answer: until `untilMs`, every call that is not in the cache fails at once with its message. */
  private quotaSpent: { untilMs: number; message: string } | null = null;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<Fetched>>();
  /** Per host: when the last request was sent, and the tail of the queue of requests waiting for the host. */
  private readonly lanes = new Map<string, { lastAtMs: number; tail: Promise<unknown> }>();
  readonly stats: CacheStats = { hits: 0, misses: 0, requests: 0 };

  constructor(options: ClientOptions = {}) {
    this.config = options.config ?? configFromEnv();
    // Called through a wrapper so `this` is the global object: an unbound fetch throws "Illegal invocation" in browsers.
    this.fetchImpl = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.minIntervalMs = options.minIntervalMs ?? this.config.minIntervalMs;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 500;
    this.quotaPauseMs = options.quotaPauseMs ?? QUOTA_PAUSE_MS;
  }

  /**
   * Fails at once while the key's calls are used up (DES-1072): requests waiting in the host's lane behind the one that
   * learned it fail too, instead of each spending a call and its retries.
   */
  private checkQuota(url: string): void {
    if (this.quotaSpent === null) return;
    const { untilMs, message } = this.quotaSpent;
    if (this.now() >= untilMs) {
      this.quotaSpent = null;
      return;
    }
    const until = new Date(untilMs).toISOString();
    throw new CoinGeckoError(`${message} (not asked again until ${until})`, 429, QUOTA_SPENT_CODE, url);
  }

  /** The full URL for a path on one of the two APIs. Query keys are sorted so equal requests share a cache entry. */
  url(kind: ApiKind, path: string, query: Query = {}): string {
    const base = kind === "core" ? this.config.coreBase : this.config.onchainBase;
    const params = Object.entries(query)
      .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    return `${base}${path}${params === "" ? "" : `?${params}`}`;
  }

  /** GET a JSON body, from the cache when an entry younger than `ttlMs` exists. */
  async get(kind: ApiKind, path: string, query: Query, ttlMs: number): Promise<Fetched> {
    const url = this.url(kind, path, query);
    const hit = this.cache.get(url);
    if (hit !== undefined && hit.expiresAtMs > this.now()) {
      this.stats.hits += 1;
      return { body: hit.body, fetchedAt: new Date(hit.fetchedAtMs).toISOString(), cached: true };
    }
    const pending = this.inFlight.get(url);
    if (pending !== undefined) {
      this.stats.hits += 1;
      const shared = await pending;
      return { ...shared, cached: true };
    }
    this.checkQuota(url);
    this.stats.misses += 1;
    const request = this.inLane(url, () => this.fetchWithRetry(url)).then((body) => {
      const fetchedAtMs = this.now();
      this.remember(url, { body, fetchedAtMs, expiresAtMs: fetchedAtMs + ttlMs });
      return { body, fetchedAt: new Date(fetchedAtMs).toISOString(), cached: false };
    });
    this.inFlight.set(url, request);
    try {
      return await request;
    } finally {
      this.inFlight.delete(url);
    }
  }

  /** Wraps parsed data in the mainnet-data envelope. */
  sourced<T>(tool: CoinGeckoTool, fetched: Pick<Fetched, "fetchedAt" | "cached">, data: T): Sourced<T> {
    return {
      source: MAINNET_DATA,
      provider: "coingecko",
      tool,
      plan: this.config.plan,
      fetchedAt: fetched.fetchedAt,
      cached: fetched.cached,
      data,
    };
  }

  /** Drops every cached response. */
  clearCache(): void {
    this.cache.clear();
  }

  private remember(url: string, entry: CacheEntry): void {
    this.cache.delete(url);
    this.cache.set(url, entry);
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /** Runs inside the host's lane: retries and their waits hold the lane, so a 429 pauses every request to that host. */
  private async fetchWithRetry(url: string): Promise<unknown> {
    const lane = this.lanes.get(new URL(url).host);
    for (let attempt = 0; ; attempt += 1) {
      this.checkQuota(url);
      if (lane !== undefined) {
        const wait = lane.lastAtMs + this.minIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
        lane.lastAtMs = this.now();
      }
      this.stats.requests += 1;
      let status: number;
      let text: string;
      let retryAfter: string | null;
      try {
        const res = await this.fetchImpl(url, {
          headers: { ...this.config.headers },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = res.status;
        retryAfter = res.headers.get("retry-after");
        text = await res.text();
      } catch (error) {
        if (attempt < this.maxRetries) {
          await this.sleep(backoffMs(attempt, null, 0));
          continue;
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new CoinGeckoError(`CoinGecko request failed: ${reason}`, 0, null, url);
      }
      if (status === 200) {
        try {
          return JSON.parse(text);
        } catch {
          throw new CoinGeckoError("CoinGecko returned a body that is not JSON", status, null, url);
        }
      }
      const { code, message } = readError(text);
      const error = new CoinGeckoError(
        `CoinGecko ${status}${code === null ? "" : ` (code ${code})`}: ${message ?? "request failed"}`,
        status,
        code,
        url,
      );
      if (code === QUOTA_SPENT_CODE) {
        this.quotaSpent = { untilMs: this.now() + this.quotaPauseMs, message: error.message };
        throw error;
      }
      const retryable = status === 429 || status >= 500;
      if (retryable && attempt < this.maxRetries) {
        await this.sleep(backoffMs(attempt, retryAfter, status));
        continue;
      }
      throw error;
    }
  }

  /** Requests to one host run one at a time (with their retries), each send at least `minIntervalMs` after the last. */
  private inLane<T>(url: string, run: () => Promise<T>): Promise<T> {
    const host = new URL(url).host;
    const lane = this.lanes.get(host) ?? { lastAtMs: Number.NEGATIVE_INFINITY, tail: Promise.resolve() };
    this.lanes.set(host, lane);
    const turn = lane.tail.then(run);
    lane.tail = turn.catch(() => undefined);
    return turn;
  }
}

/**
 * Retry-After seconds when the server sent them (capped at a minute). Otherwise a 429 waits 10 s, 20 s, 40 s (the
 * keyless limit is per minute, so a short wait only spends another call), and a 5xx or network error 1 s, 2 s, 4 s.
 */
function backoffMs(attempt: number, retryAfter: string | null, status: number): number {
  const sec = retryAfter === null ? Number.NaN : Number(retryAfter);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec, 60) * 1000;
  if (status === 429) return Math.min(10_000 * 2 ** attempt, 60_000);
  return 1000 * 2 ** attempt;
}

/** CoinGecko errors come as {status:{error_code,error_message}}, {error:"..."} or {errors:[{title}]} (GeckoTerminal). */
function readError(text: string): { code: number | null; message: string | null } {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const status = body.status as Record<string, unknown> | undefined;
    if (status !== undefined && typeof status === "object" && status !== null) {
      const code = typeof status.error_code === "number" ? status.error_code : null;
      const message = typeof status.error_message === "string" ? status.error_message : null;
      return { code, message };
    }
    if (typeof body.error === "string") return { code: null, message: body.error };
    if (Array.isArray(body.errors)) {
      const first = body.errors[0] as Record<string, unknown> | undefined;
      const title = first?.title ?? first?.detail;
      if (typeof title === "string") return { code: null, message: title };
    }
  } catch {
    // Not JSON (an HTML error page): fall through.
  }
  return { code: null, message: text.slice(0, 200) || null };
}
