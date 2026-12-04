/**
 * The agent's reference checks for a move the agent sends as its own outside a meeting ("Shrink to fit", DES-829). In a
 * meeting Nyx runs them (`referencePrice` in ../agents/tools.ts, reference-missing and reference-deviation); a shrunk
 * move skips the meeting, so the executor runs the same rules right before it shows or sends one. Whether a price still
 * counts is the shared rule (`referenceFreshness` in @familiar/shared), as for Nyx and the replayer.
 */
import {
  CHAINS,
  type ChainKey,
  type Hex,
  REFERENCE_MAX_DEVIATION,
  type ReferencePrice,
  referenceFreshness,
  referenceValidUntilMs,
} from "@familiar/shared";

/** The chain's reference price for a pool (the replayer's, as the council reads it). */
export interface ReferenceReader {
  read(chain: ChainKey, poolId: Hex): ReferencePrice | null;
}

export interface ReferenceLimits {
  /** Largest pool-vs-reference gap (0.02 = 2%). */
  maxDeviation: number;
  /**
   * Oldest reference taken, in seconds. Unset: the shared rule's limit for the source (Chainlink 90 000 s; the Unichain
   * replay price is historic by design and never stale, whatever this says).
   */
  maxAgeSec?: number;
}

/** The council's limits, so a shrunk move passes only where the agents would move alone. */
export const REFERENCE_LIMITS: ReferenceLimits = { maxDeviation: REFERENCE_MAX_DEVIATION };

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const price = (x: number) => (x >= 100 ? x.toFixed(2) : x.toPrecision(4));
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/**
 * Why the agent would not move the pool alone now, or null when the reference allows it: there must be a reference
 * from the chain's own source that still counts by the shared rule, and the pool price (quote per base, as the
 * reference) within the deviation of it.
 */
export function referenceRefusal(
  chain: ChainKey,
  quote: ReferencePrice | null,
  poolPrice: number,
  nowMs: number,
  limits: ReferenceLimits = REFERENCE_LIMITS,
): string | null {
  if (!quote || !(quote.price > 0))
    return "there is no reference price for this pool, so the agent will not move it alone";
  const expected = CHAINS[chain].referencePrice;
  if (quote.source !== expected) {
    return `the reference came from ${quote.source}, but this chain's reference is ${expected}, so the agent will not move alone`;
  }
  const freshness = referenceFreshness(quote, nowMs, limits.maxAgeSec);
  if (!freshness.ok) {
    return `${lowerFirst(freshness.reason)}, so there is no fresh reference and the agent will not move alone`;
  }
  const deviation = Math.abs(poolPrice / quote.price - 1);
  if (!(deviation <= limits.maxDeviation)) {
    return `the pool price ${price(poolPrice)} is ${pct(deviation)} from the reference ${price(quote.price)}, more than ${pct(limits.maxDeviation)}; possible manipulation, so the agent holds`;
  }
  return null;
}

/**
 * When a reference stops counting (ms since the epoch), by the shared rule: its time plus the source's limit (or the
 * override). Null when it never expires (the Unichain replay price), its time does not parse, or there is none.
 */
export function referenceNotAfter(
  quote: ReferencePrice | null,
  limits: ReferenceLimits = REFERENCE_LIMITS,
): number | null {
  return quote ? referenceValidUntilMs(quote, limits.maxAgeSec) : null;
}
