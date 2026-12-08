import type { Stamp } from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import type { PoolOption } from "./pools.ts";

/**
 * Where the range card gets its backtest prices: the mainnet Orca pool over the last 30 days, from CoinGecko trades and
 * OHLCV (sol/data). Until that API is served, a seeded sample stands in.
 */
export interface PriceHistorySource {
  /** Prices (token1 per token0) at a fixed interval over the last 30 days, oldest first. */
  last30Days(pool: PoolOption): Promise<number[]>;
  /** Who supplies the prices: "demo" for the seeded sample. */
  stamp: Stamp;
}

export const SAMPLES_PER_DAY = 96; // one every 15 minutes

/** Small seeded PRNG (mulberry32) so the sample history is the same on every load. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * A mean-reverting random walk around `price` with about `spread` standard deviation (0.035 = 3.5%), so the window
 * spends most of its time near the price with thinner tails out to ±10%. Stand-in data, not a market model.
 */
export function sampleHistory(price: number, seedKey: string, days = 30, spread = 0.035): number[] {
  const rand = seeded(hashString(seedKey));
  const n = days * SAMPLES_PER_DAY;
  const pull = 0.01;
  const sigma = spread * Math.sqrt(2 * pull);
  const logs: number[] = [];
  let x = 0;
  for (let i = 0; i < n; i++) {
    // Box-Muller
    const z = Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
    x += -pull * x + sigma * z;
    logs.push(x);
  }
  const mean = logs.reduce((a, b) => a + b, 0) / n;
  return logs.map((l) => price * Math.exp(l - mean));
}

/** Sample source used until the data API serves the mainnet history. */
export const sampleHistorySource: PriceHistorySource = {
  stamp: DEMO_STAMP,
  async last30Days(pool) {
    return sampleHistory(pool.price, pool.id);
  },
};
