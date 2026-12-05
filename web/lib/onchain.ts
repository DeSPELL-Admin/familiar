import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import { encodeFunctionData, parseAbi, parseUnits } from "viem";
import type { Amounts } from "./deposit.ts";
import type { PoolOption } from "./pools.ts";
import type { PriceRange } from "./range.ts";

/**
 * Our pool and factory on each testnet, copied from contracts/deployments/<chainId>.json (onchain.test.ts checks the
 * copy). Both sides are 18-decimal test tokens anyone can mint (tETH or tHBAR, and tUSD); the screens call them by
 * the asset whose price the pool follows (ETH, HBAR, USDC).
 */
export interface PoolDeployment {
  chain: ChainKey;
  chainId: number;
  factory: Hex;
  hook: Hex;
  poolId: Hex;
  /** The asset the price is quoted for (PoolOption.token0 on screen). */
  baseToken: Hex;
  /** The quote asset (PoolOption.token1 on screen). */
  quoteToken: Hex;
  baseSymbol: string;
  quoteSymbol: string;
  baseDecimals: number;
  quoteDecimals: number;
  fee: number;
  tickSpacing: number;
}

export const DEPLOYMENTS: Record<PoolOption["id"], PoolDeployment> = {
  "eth-usdc": {
    chain: "unichain-sepolia",
    chainId: 1301,
    factory: "0xd36A6448130389d803d8F34D29acdf0B19Da6Eda",
    hook: "0x3D41D1c7675B395Aa636216985BbA919Ef22Aa00",
    poolId: "0xcca2adb96c66efd7bd37182f1475563622f9426c9361071e4710c7b9486b2433",
    baseToken: "0x5775B6fE76d1E95B08fc27b7d284F0e04281a846",
    quoteToken: "0x59bC16756696551Edc7b787c2B8761e73fAAC54d",
    baseSymbol: "tETH",
    quoteSymbol: "tUSD",
    baseDecimals: 18,
    quoteDecimals: 18,
    fee: 3000,
    tickSpacing: 10,
  },
  "hbar-usdc": {
    chain: "hedera-testnet",
    chainId: 296,
    factory: "0x9290dcdc60E31f0C731FD9Cc13bc44A7411B8623",
    hook: "0x38Cb1825634A4ecd3CC74187BA93DB0D09812A00",
    poolId: "0xbf3145f9993a79f0d5203b4cf96315610f6fe92997311712a58c853f1c0d16dd",
    baseToken: "0x1A987ae5d0AEc46c83802ee0AECFb297C3c0b779",
    quoteToken: "0x1511521c11e8ad27aA19729aC9FAcD0F3e39aeBF",
    baseSymbol: "tHBAR",
    quoteSymbol: "tUSD",
    baseDecimals: 18,
    quoteDecimals: 18,
    fee: 3000,
    tickSpacing: 10,
  },
};

export const FACTORY_ABI = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function createVault(PoolKey key, int24 tickLower, int24 tickUpper, address agent, uint8 tierCeiling, uint256 amount0, uint256 amount1) returns (address vault)",
  "function vaultOf(address owner, bytes32 poolId) view returns (address)",
  "error VaultExists(address vault)",
  "event VaultCreated(address indexed vault, address indexed owner, address indexed agent, bytes32 poolId, uint8 tierCeiling)",
]);

/** ERC20 plus the test tokens' open `mint` (solmate MockERC20). */
export const TOKEN_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function mint(address to, uint256 value)",
]);

/** v4 keeps currency0 < currency1 by address: on Hedera tUSD sorts first, so the pool's price is HBAR per tUSD. */
export function baseIsToken0(d: PoolDeployment): boolean {
  return BigInt(d.baseToken) < BigInt(d.quoteToken);
}

export function poolKey(d: PoolDeployment) {
  const first = baseIsToken0(d);
  return {
    currency0: first ? d.baseToken : d.quoteToken,
    currency1: first ? d.quoteToken : d.baseToken,
    fee: d.fee,
    tickSpacing: d.tickSpacing,
    hooks: d.hook,
  } as const;
}

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
const LOG_BASE = Math.log(1.0001);

/**
 * What turns screen prices into one pool's ticks: whether the base token is currency0, both decimals, the tick spacing.
 * A deploy record has it; so does the server's plan for a vault (the vault's own pool).
 */
export interface TickGrid {
  baseIsToken0: boolean;
  baseDecimals: number;
  quoteDecimals: number;
  tickSpacing: number;
}

const gridOf = (d: PoolDeployment | TickGrid): TickGrid =>
  "baseToken" in d
    ? {
        baseIsToken0: baseIsToken0(d),
        baseDecimals: d.baseDecimals,
        quoteDecimals: d.quoteDecimals,
        tickSpacing: d.tickSpacing,
      }
    : d;

/** The pool's raw price (token1 units per token0 unit) for a screen price (quote per base). */
function rawPoolPrice(g: TickGrid, quotePerBase: number): number {
  return g.baseIsToken0
    ? quotePerBase * 10 ** (g.quoteDecimals - g.baseDecimals)
    : (1 / quotePerBase) * 10 ** (g.baseDecimals - g.quoteDecimals);
}

/** Screen price (quote per base) from the pool's human price (token1 per token0, PoolSnapshot.price). */
export function quotePerBase(d: PoolDeployment, token1PerToken0: number): number {
  return baseIsToken0(d) ? token1PerToken0 : 1 / token1PerToken0;
}

// A price that is a tick's own (the server's range, read back) lands on that tick, not a spacing out from it.
const EDGE = 1e-6;

/** The tick one edge of a screen range rounds to (outwards, as `rangeTicks`): the min price's, or the max price's. */
export function edgeTick(d: PoolDeployment | TickGrid, price: number, side: "lo" | "hi"): number {
  const g = gridOf(d);
  const s = g.tickSpacing;
  const t = Math.log(rawPoolPrice(g, price)) / LOG_BASE / s;
  // The min price is the lower tick when the base is currency0; otherwise the price runs the other way.
  return ((side === "lo") === g.baseIsToken0 ? Math.floor(t + EDGE) : Math.ceil(t - EDGE)) * s;
}

/** A screen price's tick, not rounded to the spacing: how far a price moved, counted in ticks. */
export function exactTick(d: PoolDeployment | TickGrid, price: number): number {
  return Math.log(rawPoolPrice(gridOf(d), price)) / LOG_BASE;
}

/** The screen range (quote per base) a tick range covers: the way back from `rangeTicks`, without its rounding. */
export function tickRangePrices(
  d: PoolDeployment | TickGrid,
  ticks: { tickLower: number; tickUpper: number },
): PriceRange {
  const g = gridOf(d);
  const price = (tick: number) =>
    g.baseIsToken0
      ? 1.0001 ** tick * 10 ** (g.baseDecimals - g.quoteDecimals)
      : 10 ** (g.baseDecimals - g.quoteDecimals) / 1.0001 ** tick;
  return g.baseIsToken0
    ? { lo: price(ticks.tickLower), hi: price(ticks.tickUpper) }
    : { lo: price(ticks.tickUpper), hi: price(ticks.tickLower) };
}

/**
 * Ticks for a screen range, rounded outwards to the tick spacing so the position covers at least the range the user
 * chose. On a pool where the base token is currency1 the price runs the other way, so the edges swap.
 */
export function rangeTicks(d: PoolDeployment | TickGrid, range: PriceRange): { tickLower: number; tickUpper: number } {
  if (!(range.lo > 0 && range.hi > range.lo)) throw new Error("the range needs 0 < min < max");
  const g = gridOf(d);
  const a = Math.log(rawPoolPrice(g, range.lo)) / LOG_BASE;
  const b = Math.log(rawPoolPrice(g, range.hi)) / LOG_BASE;
  const s = g.tickSpacing;
  const minUsable = Math.ceil(MIN_TICK / s) * s;
  const maxUsable = Math.floor(MAX_TICK / s) * s;
  let tickLower = Math.max(minUsable, Math.floor(Math.min(a, b) / s + EDGE) * s);
  let tickUpper = Math.min(maxUsable, Math.ceil(Math.max(a, b) / s - EDGE) * s);
  if (tickUpper <= tickLower) {
    if (tickUpper + s <= maxUsable) tickUpper += s;
    else tickLower -= s;
  }
  return { tickLower, tickUpper };
}

/** A position's screen range (quote per base, low to high) from its ticks: `rangeTicks` the other way round. */
export function rangeAtTicks(d: PoolDeployment, ticks: { tickLower: number; tickUpper: number }): [number, number] {
  const screen = (tick: number) => {
    const raw = 1.0001 ** tick;
    return baseIsToken0(d)
      ? raw * 10 ** (d.baseDecimals - d.quoteDecimals)
      : 10 ** (d.baseDecimals - d.quoteDecimals) / raw;
  };
  const a = screen(ticks.tickLower);
  const b = screen(ticks.tickUpper);
  return [Math.min(a, b), Math.max(a, b)];
}

/** A screen amount in token units; at most `decimals` places, never negative. */
export function toUnits(amount: number, decimals: number): bigint {
  if (!(amount > 0) || !Number.isFinite(amount)) return 0n;
  // From 1e21 up toFixed writes an exponent, which parseUnits refuses: such an amount has no fraction left anyway.
  if (amount >= 1e21) return BigInt(amount) * 10n ** BigInt(decimals);
  return parseUnits(amount.toFixed(Math.min(decimals, 20)), decimals);
}

/** Screen amounts [base, quote] as token units [base, quote]. */
export function amountUnits(d: PoolDeployment, amounts: Amounts): [bigint, bigint] {
  return [toUnits(amounts[0], d.baseDecimals), toUnits(amounts[1], d.quoteDecimals)];
}

export interface Call {
  to: Hex;
  data: Hex;
  /** Native value in wei, for a plain transfer. */
  value?: bigint;
}

export function approveCall(token: Hex, spender: Hex, amount: bigint): Call {
  return { to: token, data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "approve", args: [spender, amount] }) };
}

export function mintCall(token: Hex, to: Hex, amount: bigint): Call {
  return { to: token, data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "mint", args: [to, amount] }) };
}

/** `createVault` for the draft: the caller becomes the owner, both amounts are pulled from them (approved first). */
export function createVaultCall(
  d: PoolDeployment,
  input: { range: PriceRange; amounts: Amounts; agent: Hex; tierCeiling: number },
): Call {
  const { tickLower, tickUpper } = rangeTicks(d, input.range);
  const [base, quote] = amountUnits(d, input.amounts);
  const first = baseIsToken0(d);
  return {
    to: d.factory,
    data: encodeFunctionData({
      abi: FACTORY_ABI,
      functionName: "createVault",
      args: [
        poolKey(d),
        tickLower,
        tickUpper,
        input.agent,
        input.tierCeiling,
        first ? base : quote,
        first ? quote : base,
      ],
    }),
  };
}

/**
 * Native coin sent to the agent wallet when it holds less than `floor`: it pays the gas of the agent's moves and of its
 * ERC-8004 registration. Hedera gas costs more per transaction in HBAR terms, so it gets more.
 */
export const AGENT_GAS: Record<ChainKey, { floor: bigint; send: bigint; text: string }> = {
  "unichain-sepolia": { floor: parseUnits("0.001", 18), send: parseUnits("0.002", 18), text: "0.002 ETH" },
  "hedera-testnet": { floor: parseUnits("2", 18), send: parseUnits("5", 18), text: "5 HBAR" },
};

export function txUrl(chain: ChainKey, hash: Hex): string {
  return `${CHAINS[chain].explorerUrl}/tx/${hash}`;
}
