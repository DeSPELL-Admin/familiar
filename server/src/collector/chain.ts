/**
 * Contract reads the collector makes: the pool's state when it is first registered (StateView-style `extsload`), and
 * each watched vault once per wake check. The cooldown comes from the vault (DES-816 `limit()` and `lastMoveAt`); the
 * server keeps no cooldown of its own.
 */
import type { Hex } from "@familiar/shared";
import { type Address, parseAbi } from "viem";
import { decodeSlot0, poolLiquiditySlot, poolManagerAbi, poolStateSlot } from "../replayer/v4.ts";

export const vaultViewAbi = parseAbi([
  "function poolId() view returns (bytes32)",
  "function tickLower() view returns (int24)",
  "function tickUpper() view returns (int24)",
  "function hasRange() view returns (bool)",
  "function tier() view returns (uint8)",
  "function tierCeiling() view returns (uint8)",
  "function lastMoveAt() view returns (uint64)",
  "function limit() view returns ((uint16 shareBps, uint8 moveMultiple, uint32 cooldown))",
  "function agent() view returns (address)",
]);

/** The part of a viem public client the readers use. */
export interface ReadClient {
  // biome-ignore lint/suspicious/noExplicitAny: viem's readContract generics are too deep to restate here.
  readContract(args: any): Promise<any>;
  getBlockNumber(): Promise<bigint>;
}

export interface PoolStateRead {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  blockNumber: number;
}

export async function readPoolState(client: ReadClient, poolManager: Address, poolId: Hex): Promise<PoolStateRead> {
  // Both slots at one block, so price and liquidity belong together.
  const block = await client.getBlockNumber();
  const blockNumber = Number(block);
  const [slot0, liquidity] = (await Promise.all([
    client.readContract({
      address: poolManager,
      abi: poolManagerAbi,
      functionName: "extsload",
      args: [poolStateSlot(poolId)],
      blockNumber: block,
    }),
    client.readContract({
      address: poolManager,
      abi: poolManagerAbi,
      functionName: "extsload",
      args: [poolLiquiditySlot(poolId)],
      blockNumber: block,
    }),
  ])) as [Hex, Hex];
  const { sqrtPriceX96, tick } = decodeSlot0(slot0);
  if (sqrtPriceX96 === 0n) throw new Error(`pool ${poolId} is not initialized`);
  return { sqrtPriceX96, tick, liquidity: BigInt(liquidity), blockNumber };
}

/** What the wake check needs from one vault, read from the contract. */
export interface VaultView {
  vault: Address;
  poolId: Hex;
  /** false before the first deposit: nothing to manage yet. */
  hasRange: boolean;
  tickLower: number;
  tickUpper: number;
  tier: number;
  /** The preset: the highest tier the record can reach alone (docs/plan.md "Presets"). */
  tierCeiling: number;
  /** Unix seconds of the last range move (any mover), 0 if none. */
  lastMoveAt: number;
  /** The current tier's cooldown in seconds, from the contract. 0 at tier 0. */
  cooldownSec: number;
  /** The vault's agent wallet; the zero address while the owner has paused the council (or closed the vault). */
  agent: Address;
}

/** What the chat answers while a vault's council is paused. */
export const PAUSED_REPLY = "The council is paused. Resume it to let it meet.";

/**
 * The owner paused the council (`setAgent(0)`, also part of closing the vault): no wake, meeting or move until an
 * agent is set again (Resume).
 */
export function councilPaused(view: Pick<VaultView, "agent">): boolean {
  return BigInt(view.agent) === 0n;
}

export async function readVault(client: ReadClient, vault: Address): Promise<VaultView> {
  const read = (functionName: string) => client.readContract({ address: vault, abi: vaultViewAbi, functionName });
  const [poolId, tickLower, tickUpper, hasRange, tier, tierCeiling, lastMoveAt, limit, agent] = await Promise.all([
    read("poolId"),
    read("tickLower"),
    read("tickUpper"),
    read("hasRange"),
    read("tier"),
    read("tierCeiling"),
    read("lastMoveAt"),
    read("limit"),
    read("agent"),
  ]);
  return {
    vault,
    poolId: (poolId as Hex).toLowerCase() as Hex,
    hasRange: hasRange as boolean,
    tickLower: Number(tickLower),
    tickUpper: Number(tickUpper),
    tier: Number(tier),
    tierCeiling: Number(tierCeiling),
    lastMoveAt: Number(lastMoveAt),
    cooldownSec: Number((limit as { cooldown: number }).cooldown),
    agent: agent as Address,
  };
}
