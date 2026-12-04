import type { ReferencePriceSource } from "./chains.ts";

/**
 * When a reference price still counts. One rule for the replayer, Nyx's reference gate and the executor (DES-821).
 *
 * - mainnet-replay (Unichain): the replayed mainnet minute is historic by design, so it never goes stale.
 * - chainlink (Hedera): the HBAR/USD feed updates on a 0.5% move or at least every 86 400 s (its heartbeat, from the
 *   Chainlink feed list). A quiet market can leave the last update a day old and still within 0.5% of the market, so
 *   the limit is the heartbeat plus an hour for a late Hedera round, not a fixed minute.
 */
export const REFERENCE_MAX_AGE_SEC: Readonly<Record<ReferencePriceSource, number | null>> = {
  "mainnet-replay": null,
  chainlink: 90_000,
};

/** A price time this far ahead of our clock still counts (clock skew between hosts); further ahead is unusable. */
export const REFERENCE_CLOCK_SKEW_SEC = 5;

/** Largest pool-vs-reference gap before the agents suspect manipulation (0.02 = 2%). */
export const REFERENCE_MAX_DEVIATION = 0.02;

/** How each source is named in reasons and logs. */
export const REFERENCE_SOURCE_LABEL: Readonly<Record<ReferencePriceSource, string>> = {
  "mainnet-replay": "mainnet replay",
  chainlink: "Chainlink",
};

/** The part of a reference price the freshness rule looks at; `at` is ISO-8601 (Chainlink: the round's updatedAt). */
export interface ReferenceTime {
  source: ReferencePriceSource;
  at: string;
}

export type ReferenceFreshness =
  | {
      ok: true;
      /** Seconds since `at` (0 when slightly ahead of our clock); null for a source that never goes stale. */
      ageSec: number | null;
      /** Unix ms after which this price no longer counts; null when it never expires. */
      validUntilMs: number | null;
    }
  | {
      ok: false;
      /** no-time: `at` does not parse. future: `at` is ahead of our clock by more than the skew. stale: too old. */
      problem: "no-time" | "future" | "stale";
      ageSec: number | null;
      maxAgeSec: number;
      /** One English sentence for logs and gate reasons, e.g. "The Chainlink price is 90100 s old (limit 90000 s)". */
      reason: string;
    };

/** The limit for `source`, or null when its prices never go stale. */
export function referenceMaxAgeSec(source: ReferencePriceSource): number | null {
  return REFERENCE_MAX_AGE_SEC[source];
}

/**
 * The limit that applies to `quote`: null when its source never goes stale (an override cannot change that), else the
 * override when given, else the source's own.
 */
function limitFor(quote: ReferenceTime, maxAgeSec: number | undefined): number | null {
  const own = referenceMaxAgeSec(quote.source);
  return own === null ? null : (maxAgeSec ?? own);
}

/**
 * Unix ms after which `quote` no longer counts; null for a source that never expires or a time that does not parse.
 * `maxAgeSec` overrides the limit of a source that expires.
 */
export function referenceValidUntilMs(quote: ReferenceTime, maxAgeSec?: number): number | null {
  const limit = limitFor(quote, maxAgeSec);
  if (limit === null) return null;
  const at = Date.parse(quote.at);
  return Number.isFinite(at) ? at + limit * 1000 : null;
}

/**
 * Whether `quote` counts at `nowMs`. `maxAgeSec` overrides the limit of a source that expires (tests, tighter callers);
 * a source with no limit (the mainnet replay) is always fresh, whatever its time says or the override.
 */
export function referenceFreshness(quote: ReferenceTime, nowMs: number, maxAgeSec?: number): ReferenceFreshness {
  const limit = limitFor(quote, maxAgeSec);
  if (limit === null) return { ok: true, ageSec: null, validUntilMs: null };
  return freshnessWithin(quote, nowMs, limit);
}

function freshnessWithin(quote: ReferenceTime, nowMs: number, maxAgeSec: number): ReferenceFreshness {
  const label = REFERENCE_SOURCE_LABEL[quote.source];
  const at = Date.parse(quote.at);
  if (!Number.isFinite(at)) {
    return { ok: false, problem: "no-time", ageSec: null, maxAgeSec, reason: `The ${label} price has no usable time` };
  }
  const age = (nowMs - at) / 1000;
  if (age < -REFERENCE_CLOCK_SKEW_SEC) {
    return {
      ok: false,
      problem: "future",
      ageSec: null,
      maxAgeSec,
      reason: `The ${label} price is timed ${formatSec(-age)} ahead of our clock (more than ${REFERENCE_CLOCK_SKEW_SEC} s)`,
    };
  }
  const ageSec = Math.max(0, age);
  if (ageSec > maxAgeSec) {
    return {
      ok: false,
      problem: "stale",
      ageSec,
      maxAgeSec,
      reason: `The ${label} price is ${formatSec(ageSec)} old (limit ${formatSec(maxAgeSec)})`,
    };
  }
  return { ok: true, ageSec, validUntilMs: at + maxAgeSec * 1000 };
}

function formatSec(seconds: number): string {
  return `${Math.round(seconds)} s`;
}
