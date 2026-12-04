/**
 * Fixed scenarios for the council tests and the demo (`pnpm --filter @familiar/server council:demo`). Each builds a fake
 * world around one tWETH/tUSDC pool and one vault, then says what the council is asked.
 */
import type { Hex, PresetId, Tier, WakeReason } from "@familiar/shared";
import { poolToReferencePrice } from "../replayer/pool-math.ts";
import type { MeetingRequest } from "./council.ts";
import { DEMO_POOL, FakeWorld, syntheticHistory } from "./fake.ts";
import type { PoolInfo } from "./ports.ts";

export const NOW = Date.parse("2026-12-05T03:00:00.000Z");
export const UNICHAIN_POOL: Hex = `0x${"11".repeat(32)}`;
export const HEDERA_POOL: Hex = `0x${"22".repeat(32)}`;
export const VAULT: Hex = "0x000000000000000000000000000000000000fa01";
export const SECOND_VAULT: Hex = "0x000000000000000000000000000000000000fa02";
export const WIDTH = 960;

export interface Scenario {
  name: string;
  title: string;
  world: FakeWorld;
  request: MeetingRequest;
}

interface PoolSetup {
  chain?: "unichain-sepolia" | "hedera-testnet";
  /** Defaults to tWETH/tUSDC with tWETH as currency0. */
  info?: PoolInfo;
  /** Pool price, token1 per token0. */
  price?: number;
  /** 24h change that led to `price`. */
  dayChange?: number;
  lastHourMove?: number;
  volumeUsd?: number;
  /** Quote per base, as the replayer reports it. Defaults to the pool price in that unit. */
  reference?: { price: number; ageSec: number } | null;
  othersLiquidity?: number;
}

interface VaultSetup {
  tier?: Tier;
  center?: number;
  lastMoveMinAgo?: number | null;
  address?: Hex;
  valueUsd?: number;
  idleUsd?: number;
}

export function buildWorld(pool: PoolSetup = {}, vault: VaultSetup = {}): { world: FakeWorld; poolId: Hex } {
  const chain = pool.chain ?? "unichain-sepolia";
  const poolId = chain === "hedera-testnet" ? HEDERA_POOL : UNICHAIN_POOL;
  const price = pool.price ?? 3000;
  const world = new FakeWorld(NOW);
  const bars = syntheticHistory({
    hours: 168,
    endPrice: price,
    endTime: new Date(NOW).toISOString(),
    hourlyVol: 0.004,
    drift: Math.log(1 + (pool.dayChange ?? 0)) / 24,
    trendHours: 24,
    volumeUsd: pool.volumeUsd ?? 60_000,
    seed: 11,
    ...(pool.lastHourMove === undefined ? {} : { lastHourMove: pool.lastHourMove }),
  });
  const info = pool.info ?? DEMO_POOL;
  const reference =
    pool.reference === undefined ? { price: poolToReferencePrice(price, info.base), ageSec: 4 } : pool.reference;
  world.addPool({
    chain,
    poolId,
    info,
    price,
    bars,
    reference: reference && {
      source: chain === "hedera-testnet" ? "chainlink" : "mainnet-replay",
      price: reference.price,
      at: new Date(NOW - reference.ageSec * 1000).toISOString(),
    },
    othersLiquidity: pool.othersLiquidity ?? 60_000,
  });
  world.addVault({
    chain,
    poolId,
    address: vault.address ?? VAULT,
    tier: vault.tier ?? 2,
    center: vault.center ?? price,
    widthTicks: WIDTH,
    valueUsd: vault.valueUsd ?? 10_000,
    ...(vault.idleUsd === undefined ? {} : { idleUsd: vault.idleUsd }),
    lastMoveAt:
      vault.lastMoveMinAgo === null || vault.lastMoveMinAgo === undefined
        ? null
        : new Date(NOW - vault.lastMoveMinAgo * 60_000).toISOString(),
  });
  return { world, poolId };
}

export function request(
  world: FakeWorld,
  poolId: Hex,
  options: { wake?: WakeReason; preset?: PresetId; vault?: Hex; widthTicks?: number } = {},
): MeetingRequest {
  const vault = options.vault ?? VAULT;
  const chain = [...world.pools.values()].find((p) => p.poolId === poolId)?.chain ?? "unichain-sepolia";
  return {
    snapshot: world.snapshot(chain, poolId),
    vault,
    wake: options.wake ?? "near-edge",
    preset: options.preset ?? world.vault(chain, vault).tier,
    widthTicks: options.widthTicks ?? WIDTH,
  };
}

function scenario(name: string, title: string, pool: PoolSetup, vault: VaultSetup, wake: WakeReason): Scenario {
  const { world, poolId } = buildWorld(pool, vault);
  return { name, title, world, request: request(world, poolId, { wake }) };
}

/** The price trended up a day and sits at the range's upper edge; Tier 3 lets the agents move alone. */
export const trendMove = () =>
  scenario(
    "trend-move",
    "Trend: the council moves within the tier limits",
    { dayChange: 0.045 },
    { tier: 3, center: 2870 },
    "near-edge",
  );

/** Same market at Tier 1: the rebalancing swap is over the tier's share, the simulation reverts, the owner must sign. */
export const overLimit = () =>
  scenario(
    "over-limit",
    "Over the limit: the simulated revert goes on the signature card",
    { dayChange: 0.045 },
    { tier: 1, center: 2870 },
    "near-edge",
  );

/** The replayer pushed the pool 8% off the reference within the hour: Nyx blocks it as possible manipulation. */
export const spike = () =>
  scenario(
    "spike",
    "Spike: a swap far from the reference is blocked",
    { price: 3240, lastHourMove: 0.08, reference: { price: 3000, ageSec: 3 } },
    { tier: 3, center: 2930 },
    "market-shift",
  );

/** Hedera with a Chainlink price 26 hours old (past its 24 h heartbeat + 1 h): no fresh reference, so the owner signs. */
export const staleReference = () =>
  scenario(
    "stale-reference",
    "Hedera: a stale Chainlink price sends the move to the owner",
    { chain: "hedera-testnet", dayChange: 0.045, reference: { price: 3000, ageSec: 93_600 } },
    { tier: 3, center: 2870 },
    "near-edge",
  );

/** Out of range, but so little volume that no move pays for itself: hold. */
export const smallGain = () =>
  scenario(
    "small-gain",
    "Out of range but not worth moving: hold",
    { dayChange: 0.02, volumeUsd: 1_500 },
    { tier: 3, center: 2840 },
    "out-of-range",
  );

/** A move would pay, but the vault moved five minutes ago and Tier 2's cooldown is 15 minutes: hold. */
export const cooldown = () =>
  scenario(
    "cooldown",
    "Cooldown: a paying move waits for the contract cooldown",
    { dayChange: 0.045 },
    { tier: 2, center: 2870, lastMoveMinAgo: 5 },
    "near-edge",
  );

export const SCENARIOS = [trendMove, overLimit, spike, staleReference, smallGain, cooldown];
