/**
 * The agent's reference checks for a move the agent sends as its own outside a meeting ("Shrink to fit", DES-829). In a
 * meeting Nyx runs them (`referencePrice` in ../agents/tools.ts, reference-missing and reference-deviation); a shrunk
 * move skips the meeting, so the executor runs the same rules right before it shows or sends one.
 */
import { CHAINS, type ChainKey, type Hex, type ReferencePrice } from "@familiar/shared";

/** The chain's reference price for a pool (the replayer's, as the council reads it). */
export interface ReferenceReader {
  read(chain: ChainKey, poolId: Hex): ReferencePrice | null;
}

export interface ReferenceLimits {
  /** Largest pool-vs-reference gap (0.02 = 2%). */
  maxDeviation: number;
  /** Oldest Pyth price taken, in seconds. The Unichain replay price is historic by design and not aged. */
  maxAgeSec: number;
}

/** The council's limits (council.ts), so a shrunk move passes only where the agents would move alone. */
export const REFERENCE_LIMITS: ReferenceLimits = { maxDeviation: 0.02, maxAgeSec: 60 };

/** A Pyth publish time this far ahead of our clock is still taken as fresh (as in the council). */
const CLOCK_SKEW_SEC = 5;

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const price = (x: number) => (x >= 100 ? x.toFixed(2) : x.toPrecision(4));

/**
 * Why the agent would not move the pool alone now, or null when the reference allows it: there must be a reference
 * from the chain's own source, a Pyth one no older than the limit, and the pool price (quote per base, as the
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
  if (quote.source === "pyth") {
    const age = (nowMs - Date.parse(quote.at)) / 1000;
    if (!Number.isFinite(age) || age < -CLOCK_SKEW_SEC) {
      return "the Pyth price has no usable publish time, so there is no fresh reference and the agent will not move alone";
    }
    if (age > limits.maxAgeSec) {
      return `the Pyth price is ${Math.round(age)} s old (limit ${limits.maxAgeSec} s), so there is no fresh reference and the agent will not move alone`;
    }
  }
  const deviation = Math.abs(poolPrice / quote.price - 1);
  if (!(deviation <= limits.maxDeviation)) {
    return `the pool price ${price(poolPrice)} is ${pct(deviation)} from the reference ${price(quote.price)}, more than ${pct(limits.maxDeviation)}; possible manipulation, so the agent holds`;
  }
  return null;
}

/**
 * When a reference stops being fresh enough for the agent to move alone (ms since the epoch): a Pyth price at its publish
 * time plus the age limit. Null when it does not age (the Unichain replay price) or there is none.
 */
export function referenceNotAfter(
  quote: ReferencePrice | null,
  limits: ReferenceLimits = REFERENCE_LIMITS,
): number | null {
  if (quote?.source !== "pyth") return null;
  const at = Date.parse(quote.at);
  return Number.isFinite(at) ? at + limits.maxAgeSec * 1000 : null;
}
