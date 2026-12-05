import { decodeEventLog, type Hex, parseAbi } from "viem";
import { DEPLOYMENTS, type PoolDeployment, quotePerBase } from "./onchain.ts";
import type { PoolOption } from "./pools.ts";

/**
 * The pool's price path around a council move, read from the Swap logs the collector itself reads (Hedera Mirror
 * Node). Nothing is stored: a past window is the same every time it is read. Unichain has no such public log index, so
 * a move there draws from the meeting's own numbers only.
 */

/** One price on the path: Unix ms and the screen price (quote per base). */
export interface PricePoint {
  t: number;
  price: number;
}

export interface PricePath {
  points: PricePoint[];
  /** The newest swap price in the last days, or null when the pool did not trade. */
  now: PricePoint | null;
}

/** The Hedera PoolManager our pool lives in (contracts/deployments/296.json; pool-prices.test.ts checks the copy). */
export const HEDERA_POOL_MANAGER: Hex = "0x4a48f3554Ea195A6D5C6917FF6156168330ecC21";
export const HEDERA_MIRROR = "https://testnet.mirrornode.hedera.com";

/** The longest window one request may ask for. Mirror Node topic queries span at most 7 days. */
export const MAX_WINDOW_MS = 2 * 24 * 3_600_000;
/** How far back "now" looks for the last swap. */
export const NOW_LOOKBACK_MS = 6 * 24 * 3_600_000;
/** At most this many points go to the screen; a busy window keeps the last price of each slice. */
export const MAX_POINTS = 240;
const MAX_PAGES = 10;

const SWAP_ABI = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);
/** keccak256 of the v4 Swap event. */
export const SWAP_TOPIC: Hex = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";

/** Pools whose price path can be read. */
export function hasPricePath(poolId: PoolOption["id"]): boolean {
  return DEPLOYMENTS[poolId].chain === "hedera-testnet";
}

/** The pool a meeting ran on, by its pool id (older or partial records may lack one). */
export function poolOfRecord(poolId: unknown): PoolOption["id"] | null {
  if (typeof poolId !== "string") return null;
  const hit = (Object.keys(DEPLOYMENTS) as PoolOption["id"][]).find(
    (id) => DEPLOYMENTS[id].poolId.toLowerCase() === poolId.toLowerCase(),
  );
  return hit ?? null;
}

/** Mirror Node consensus timestamp ("seconds.nanos") from Unix ms. */
export function mirrorTimestamp(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${s}.${String((ms - s * 1000) * 1_000_000).padStart(9, "0")}`;
}

/** The Mirror Node logs query for the pool's swaps in [from, to], asked of the PoolManager's own logs. */
export function swapLogsPath(
  d: PoolDeployment,
  from: number,
  to: number,
  order: "asc" | "desc",
  limit: number,
): string {
  const p = new URLSearchParams();
  p.append("topic0", SWAP_TOPIC);
  p.append("topic1", d.poolId);
  p.append("timestamp", `gte:${mirrorTimestamp(from)}`);
  p.append("timestamp", `lte:${mirrorTimestamp(to)}`);
  p.set("order", order);
  p.set("limit", String(limit));
  return `/api/v1/contracts/${HEDERA_POOL_MANAGER}/results/logs?${p}`;
}

interface MirrorLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  timestamp?: unknown;
}

/** Screen price from a Swap log's sqrtPriceX96: token1 per token0 with the decimals, then quote per base. */
export function swapPrice(d: PoolDeployment, sqrtPriceX96: bigint): number {
  const [d0, d1] =
    BigInt(d.baseToken) < BigInt(d.quoteToken) ? [d.baseDecimals, d.quoteDecimals] : [d.quoteDecimals, d.baseDecimals];
  const root = Number(sqrtPriceX96) / 2 ** 96;
  return quotePerBase(d, root * root * 10 ** (d0 - d1));
}

/** The swaps of our pool in a Mirror Node logs page, as price points (other emitters and bad logs are skipped). */
export function swapPoints(d: PoolDeployment, logs: readonly MirrorLog[]): PricePoint[] {
  const out: PricePoint[] = [];
  for (const l of logs) {
    if (typeof l.address !== "string" || l.address.toLowerCase() !== HEDERA_POOL_MANAGER.toLowerCase()) continue;
    if (!Array.isArray(l.topics) || typeof l.data !== "string" || typeof l.timestamp !== "string") continue;
    try {
      const ev = decodeEventLog({
        abi: SWAP_ABI,
        topics: l.topics as [Hex, ...Hex[]],
        data: l.data as Hex,
      });
      if (ev.args.id.toLowerCase() !== d.poolId.toLowerCase()) continue;
      const price = swapPrice(d, ev.args.sqrtPriceX96);
      const t = Math.round(Number(l.timestamp) * 1000);
      if (Number.isFinite(price) && price > 0 && Number.isFinite(t)) out.push({ t, price });
    } catch {
      // Not a Swap log after all.
    }
  }
  return out;
}

/** At most `max` points: the last price of each equal time slice, the first point kept. Already-short paths pass. */
export function thin(points: readonly PricePoint[], max = MAX_POINTS): PricePoint[] {
  if (points.length <= max) return [...points];
  const first = points[0] as PricePoint;
  const last = points.at(-1) as PricePoint;
  const span = last.t - first.t || 1;
  const slices = new Map<number, PricePoint>();
  for (const p of points) slices.set(Math.min(max - 2, Math.floor(((p.t - first.t) / span) * (max - 1))), p);
  return [first, ...[...slices.values()].filter((p) => p !== first)];
}

/** Reads the pool's swaps in [from, to] and its latest swap from the Mirror Node. */
export async function readPricePath(
  poolId: PoolOption["id"],
  from: number,
  to: number,
  nowMs: number,
  get: typeof fetch = fetch,
  base = HEDERA_MIRROR,
): Promise<PricePath> {
  const d = DEPLOYMENTS[poolId];
  if (!hasPricePath(poolId)) throw new Error(`no price path for ${poolId}`);
  const page = async (path: string) => {
    const res = await get(`${base}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    return (await res.json()) as { logs?: MirrorLog[]; links?: { next?: string | null } };
  };
  const points: PricePoint[] = [];
  let path: string | null = swapLogsPath(d, from, to, "asc", 100);
  for (let i = 0; path && i < MAX_PAGES; i++) {
    const body = await page(path);
    points.push(...swapPoints(d, body.logs ?? []));
    path = body.links?.next ?? null;
  }
  const latest = await page(swapLogsPath(d, nowMs - NOW_LOOKBACK_MS, nowMs, "desc", 1));
  return { points: thin(points), now: swapPoints(d, latest.logs ?? [])[0] ?? null };
}
