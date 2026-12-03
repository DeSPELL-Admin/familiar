/**
 * FamiliarVault (DES-816) as the executor reads it: every fact the limit check uses, read at one block, plus the pool
 * price from the PoolManager at that block.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { parseAbi } from "viem";
import type { VaultReader, VaultState } from "../agents/ports.ts";
import { VAULT_MOVE_ABI } from "../agents/simulate.ts";
import { decodeSlot0, erc20Abi, poolManagerAbi, poolStateSlot } from "../replayer/v4.ts";
import { type Limit, limitOf } from "./limits.ts";

export const VAULT_ABI = [
  ...VAULT_MOVE_ABI,
  ...parseAbi([
    "struct SwapIntent { bool zeroForOne; uint256 amountIn; uint256 minAmountOut; }",
    "struct MoveRequest { int24 tickLower; int24 tickUpper; SwapIntent swap; uint160 minSqrtPriceX96; uint160 maxSqrtPriceX96; }",
    "function rebalanceWithSignature(MoveRequest m, uint256 deadline, bytes signature)",
    "function rebalanceDigest(MoveRequest m, uint256 nonce_, uint256 deadline) view returns (bytes32)",
    "function domainSeparator() view returns (bytes32)",
    "function owner() view returns (address)",
    "function agent() view returns (address)",
    "function tier() view returns (uint8)",
    "function cooldowns() view returns (uint32[3])",
    "function lastMoveAt() view returns (uint64)",
    "function nonce() view returns (uint256)",
    "function hasRange() view returns (bool)",
    "function tickLower() view returns (int24)",
    "function tickUpper() view returns (int24)",
    "function liquidity() view returns (uint128)",
    "function poolManager() view returns (address)",
    "function poolId() view returns (bytes32)",
    "function poolKey() view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))",
    "function totalValue() view returns (uint256 amount0, uint256 amount1, uint256 valueInToken1)",
    "event Rebalanced(int24 fromLower, int24 fromUpper, int24 toLower, int24 toUpper, uint256 swapValue, uint256 vaultValue, uint8 indexed mover)",
  ]),
] as const;

/** FamiliarVaultFactory: the vaults it created, which are the only vaults the executor acts for. */
export const FACTORY_ABI = parseAbi([
  "function isVault(address account) view returns (bool)",
  "function vaultsOf(address owner) view returns (address[])",
]);

/** The part of a viem PublicClient the reads use. */
export interface ReadClient {
  // biome-ignore lint/suspicious/noExplicitAny: viem's readContract generics are not needed at this boundary.
  readContract(args: any): Promise<unknown>;
  getBlock(args: { blockNumber: bigint }): Promise<{ number: bigint | null; timestamp: bigint }>;
  getBlockNumber(args?: { cacheTime?: number }): Promise<bigint>;
}

/** One vault and its pool at one block. */
export interface VaultSnapshot {
  chain: ChainKey;
  vault: Hex;
  blockNumber: bigint;
  /** Block time, unix seconds: what the limit check judges the cooldown against. */
  timestamp: bigint;
  owner: Hex;
  agent: Hex;
  tier: number;
  cooldowns: [number, number, number];
  limit: Limit;
  /** Unix seconds, 0 when the vault never moved. */
  lastMoveAt: bigint;
  nonce: bigint;
  hasRange: boolean;
  range: { tickLower: number; tickUpper: number };
  liquidity: bigint;
  /** Position at the pool price plus idle tokens (`totalValue`), raw amounts. */
  holdings: { amount0: bigint; amount1: bigint };
  idle: { amount0: bigint; amount1: bigint };
  pool: {
    manager: Hex;
    id: Hex;
    token0: Hex;
    token1: Hex;
    fee: number;
    tickSpacing: number;
    hooks: Hex;
    sqrtPriceX96: bigint;
    tick: number;
  };
}

/** Reads a vault and its pool at `blockNumber` (default: the latest block). */
export async function readVault(
  client: ReadClient,
  chain: ChainKey,
  vault: Hex,
  blockNumber?: bigint,
): Promise<VaultSnapshot> {
  // The newest block, never viem's cached number (up to its polling interval old): a check on a block from before the
  // last move would judge a cooldown, nonce or range that is already gone.
  const block = blockNumber ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const read = <T>(functionName: string): Promise<T> =>
    client.readContract({ address: vault, abi: VAULT_ABI, functionName, blockNumber: block }) as Promise<T>;
  const [header, owner, agent, tier, cooldowns, lastMoveAt, nonce, hasRange, tickLower, tickUpper, liquidity] =
    await Promise.all([
      client.getBlock({ blockNumber: block }),
      read<Hex>("owner"),
      read<Hex>("agent"),
      read<number>("tier"),
      read<readonly [number, number, number]>("cooldowns"),
      read<bigint>("lastMoveAt"),
      read<bigint>("nonce"),
      read<boolean>("hasRange"),
      read<number>("tickLower"),
      read<number>("tickUpper"),
      read<bigint>("liquidity"),
    ]);
  const [manager, poolId, key, total] = await Promise.all([
    read<Hex>("poolManager"),
    read<Hex>("poolId"),
    read<{ currency0: Hex; currency1: Hex; fee: number; tickSpacing: number; hooks: Hex }>("poolKey"),
    read<readonly [bigint, bigint, bigint]>("totalValue"),
  ]);
  const balance = (token: Hex) =>
    client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [vault],
      blockNumber: block,
    }) as Promise<bigint>;
  const [slot0, idle0, idle1] = await Promise.all([
    client.readContract({
      address: manager,
      abi: poolManagerAbi,
      functionName: "extsload",
      args: [poolStateSlot(poolId)],
      blockNumber: block,
    }) as Promise<Hex>,
    balance(key.currency0),
    balance(key.currency1),
  ]);
  const { sqrtPriceX96, tick } = decodeSlot0(slot0);
  const steps: [number, number, number] = [Number(cooldowns[0]), Number(cooldowns[1]), Number(cooldowns[2])];
  return {
    chain,
    vault,
    blockNumber: block,
    timestamp: header.timestamp,
    owner,
    agent,
    tier: Number(tier),
    cooldowns: steps,
    limit: limitOf(Number(tier), steps),
    lastMoveAt,
    nonce,
    hasRange,
    range: { tickLower: Number(tickLower), tickUpper: Number(tickUpper) },
    liquidity,
    holdings: { amount0: total[0], amount1: total[1] },
    idle: { amount0: idle0, amount1: idle1 },
    pool: {
      manager,
      id: poolId,
      token0: key.currency0,
      token1: key.currency1,
      fee: Number(key.fee),
      tickSpacing: Number(key.tickSpacing),
      hooks: key.hooks,
      sqrtPriceX96,
      tick,
    },
  };
}

/** The council's `VaultReader` over the chain: the tier and its limits as the contract holds them. */
export function chainVaultReader(clients: Partial<Record<ChainKey, ReadClient>>): VaultReader {
  return {
    async read(chain: ChainKey, vault: Hex): Promise<VaultState> {
      const client = clients[chain];
      if (!client) throw new Error(`no RPC client for ${chain}`);
      return toVaultState(await readVault(client, chain, vault));
    },
  };
}

export function toVaultState(v: VaultSnapshot): VaultState {
  const tier0 = v.limit.moveMultiple === 0;
  return {
    poolId: v.pool.id,
    owner: v.owner,
    agent: v.agent,
    range: v.range,
    liquidity: v.liquidity.toString(),
    idle: { amount0: v.idle.amount0.toString(), amount1: v.idle.amount1.toString() },
    tier: v.tier as VaultState["tier"],
    limits: {
      shareBps: v.limit.shareBps,
      maxShift: tier0 ? null : v.limit.moveMultiple,
      cooldownSec: tier0 ? null : v.limit.cooldown,
    },
    lastMoveAt: v.lastMoveAt === 0n ? null : new Date(Number(v.lastMoveAt) * 1000).toISOString(),
  };
}
