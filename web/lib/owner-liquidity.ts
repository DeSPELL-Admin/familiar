import type { Hex } from "@familiar/shared";
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  keccak256,
  parseAbi,
  parseUnits,
  toFunctionSelector,
  zeroAddress,
} from "viem";
import { CHAIN_PARAMS } from "./chain-params.ts";
import type { Amounts } from "./deposit.ts";
import {
  approveCall,
  baseIsToken0,
  type Call,
  type PoolDeployment,
  quotePerBase,
  TOKEN_ABI,
  toUnits,
} from "./onchain.ts";
import { amountsPerLiquidity, type PriceRange } from "./range.ts";

/**
 * The owner's own liquidity on a vault (DES-890): add more (`deposit`), take some or all out (`withdraw(shareBps)`,
 * fees go out pro rata with it) and close the vault (`withdraw(10000)` then `setAgent(0)`, so the agent can't move
 * anything). Amounts on screen are [base, quote] like the rest of the web; the vault's are pool order [token0, token1].
 */
export const VAULT_OWNER_ABI = parseAbi([
  "function deposit(uint256 amount0, uint256 amount1)",
  "function withdraw(uint256 shareBps) returns (uint256 amount0, uint256 amount1)",
  "function setAgent(address newAgent)",
  "function agent() view returns (address)",
  "function totalValue() view returns (uint256 amount0, uint256 amount1, uint256 valueInToken1)",
  "function tickLower() view returns (int24)",
  "function tickUpper() view returns (int24)",
  "function owner() view returns (address)",
]);

const POOL_READ_ABI = parseAbi([
  "function poolManager() view returns (address)",
  "function extsload(bytes32 slot) view returns (bytes32)",
]);

/** PoolManager storage slot of `pools` (v4-core StateLibrary.POOLS_SLOT). */
const POOLS_SLOT = 6n;

export const BPS = 10_000;

const FLOW_SELECTORS = new Set([
  toFunctionSelector("deposit(uint256,uint256)"),
  toFunctionSelector("withdraw(uint256)"),
]);

/** A call that leaves a Deposited or Withdrawn event on the vault (not an approval, not `setAgent`). */
export function isFlowCall(call: { data: Hex }): boolean {
  return FLOW_SELECTORS.has(call.data.slice(0, 10).toLowerCase() as Hex);
}

/**
 * One `eth_call` on the vault's chain; `from` matters for owner-only functions simulated before they are sent, and
 * `block` reads the state at that block (the latest when left out).
 */
export type ReadCall = (call: { to: Hex; data: Hex; from?: Hex; block?: bigint }) => Promise<Hex>;

/** `eth_call` through the chain's public RPC, so reads work whichever network MetaMask is on. */
export function publicRead(d: PoolDeployment, fetcher: typeof fetch = (input, init) => fetch(input, init)): ReadCall {
  return async ({ block, ...call }) => {
    const res = await fetcher(CHAIN_PARAMS[d.chain].rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [call, block === undefined ? "latest" : `0x${block.toString(16)}`],
      }),
    });
    if (!res.ok) throw new Error(`the RPC answered ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { message?: unknown } };
    if (typeof body.result === "string") return body.result as Hex;
    throw new Error(typeof body.error?.message === "string" ? body.error.message : "the RPC did not answer the call");
  };
}

async function rpc(d: PoolDeployment, method: string, params: unknown[], fetcher: typeof fetch): Promise<unknown> {
  const res = await fetcher(CHAIN_PARAMS[d.chain].rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`the RPC answered ${res.status}`);
  return ((await res.json()) as { result?: unknown }).result;
}

/** The chain's latest block number through its public RPC. */
export async function readHead(
  d: PoolDeployment,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<bigint> {
  const result = await rpc(d, "eth_blockNumber", [], fetcher);
  if (typeof result !== "string") throw new Error("the RPC did not give its block number");
  return BigInt(result);
}

/** The block a sent transaction landed in, or null while the RPC does not know its receipt. */
export async function readReceiptBlock(
  d: PoolDeployment,
  hash: Hex,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<bigint | null> {
  const result = await rpc(d, "eth_getTransactionReceipt", [hash], fetcher);
  const block =
    typeof result === "object" && result !== null ? (result as { blockNumber?: unknown }).blockNumber : null;
  return typeof block === "string" ? BigInt(block) : null;
}

/** Pool order [token0, token1] in token units → screen order [base, quote] in screen units. */
export function toScreen(d: PoolDeployment, pool: readonly [bigint, bigint]): Amounts {
  const [base, quote] = baseIsToken0(d) ? [pool[0], pool[1]] : [pool[1], pool[0]];
  return [Number(formatUnits(base, d.baseDecimals)), Number(formatUnits(quote, d.quoteDecimals))];
}

/** Screen order [base, quote] → pool order [amount0, amount1] in token units. */
export function poolOrderUnits(d: PoolDeployment, amounts: Amounts): [bigint, bigint] {
  const [base, quote] = screenUnits(d, amounts);
  return baseIsToken0(d) ? [base, quote] : [quote, base];
}

/**
 * Screen amounts [base, quote] as token units, written the way the number prints ("0.2", not toFixed(18)'s
 * "0.200000000000000011"), so a deposit never asks a few wei more than the amount on screen.
 */
export function screenUnits(d: PoolDeployment, amounts: Amounts): [bigint, bigint] {
  const one = (n: number, decimals: number) => {
    if (!(n > 0) || !Number.isFinite(n)) return 0n;
    const text = String(n);
    // An exponent ("1e-7") or more places than the token has: the rounding of toUnits.
    if (/e/i.test(text) || (text.split(".")[1] ?? "").length > decimals) return toUnits(n, decimals);
    return parseUnits(text, decimals);
  };
  return [one(amounts[0], d.baseDecimals), one(amounts[1], d.quoteDecimals)];
}

export interface VaultHoldings {
  /** Position at the pool price plus idle tokens, [base, quote] (uncollected fees left out, as `totalValue` does). */
  amounts: Amounts;
  /** Quote per base at the pool price, or null when the vault holds no base token to tell it from. */
  price: number | null;
  /** The agent wallet; the zero address once the owner revoked it. */
  agent: Hex;
}

/** What the vault holds now and who its agent is. */
export async function readHoldings(d: PoolDeployment, vault: Hex, read: ReadCall): Promise<VaultHoldings> {
  const [value, agent] = await Promise.all([
    read({ to: vault, data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "totalValue" }) }),
    read({ to: vault, data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "agent" }) }),
  ]);
  const [a0, a1, inToken1] = decodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "totalValue", data: value });
  // valueInToken1 = amount0 · price + amount1, so token0's price is what amount0 adds to the value.
  const token1PerToken0 =
    a0 > 0n
      ? Number(formatUnits(inToken1 - a1, baseIsToken0(d) ? d.quoteDecimals : d.baseDecimals)) /
        Number(formatUnits(a0, baseIsToken0(d) ? d.baseDecimals : d.quoteDecimals))
      : null;
  return {
    amounts: toScreen(d, [a0, a1]),
    price: token1PerToken0 && token1PerToken0 > 0 ? quotePerBase(d, token1PerToken0) : null,
    agent: decodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "agent", data: agent }),
  };
}

/** The vault's range and the pool's price now, on screen ([base, quote] prices: quote per base). */
export interface PoolRange {
  price: number;
  range: PriceRange;
}

/**
 * The vault's ticks and the pool's price, for a vault that holds nothing to take the split from (after a 100%
 * withdraw): the price from the pool's Slot0 through the PoolManager the factory names.
 */
export async function readPoolRange(d: PoolDeployment, vault: Hex, read: ReadCall): Promise<PoolRange> {
  const call = async (to: Hex, functionName: "tickLower" | "tickUpper") =>
    decodeFunctionResult({
      abi: VAULT_OWNER_ABI,
      functionName,
      data: await read({ to, data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName }) }),
    });
  const [lower, upper, manager] = await Promise.all([
    call(vault, "tickLower"),
    call(vault, "tickUpper"),
    read({ to: d.factory, data: encodeFunctionData({ abi: POOL_READ_ABI, functionName: "poolManager" }) }).then(
      (data) => decodeFunctionResult({ abi: POOL_READ_ABI, functionName: "poolManager", data }),
    ),
  ]);
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [d.poolId, POOLS_SLOT]));
  const word = decodeFunctionResult({
    abi: POOL_READ_ABI,
    functionName: "extsload",
    data: await read({
      to: manager,
      data: encodeFunctionData({ abi: POOL_READ_ABI, functionName: "extsload", args: [slot] }),
    }),
  });
  const sqrtPriceX96 = BigInt(word) & ((1n << 160n) - 1n);
  if (sqrtPriceX96 === 0n) throw new Error("the pool has no price yet");
  // Human token1 per token0: raw price scaled by the decimals.
  const [dec0, dec1] = baseIsToken0(d) ? [d.baseDecimals, d.quoteDecimals] : [d.quoteDecimals, d.baseDecimals];
  const scale = 10 ** (dec0 - dec1);
  const human = (raw: number) => quotePerBase(d, raw * scale);
  const a = human(1.0001 ** lower);
  const b = human(1.0001 ** upper);
  return { price: human((Number(sqrtPriceX96) / 2 ** 96) ** 2), range: { lo: Math.min(a, b), hi: Math.max(a, b) } };
}

/** The split [base, quote] of a deposit into `range` at `price` (per unit of liquidity: only the ratio matters). */
export function rangeSplit({ price, range }: PoolRange): Amounts {
  const { x, y } = amountsPerLiquidity(price, range);
  return [x, y];
}

/** A vault the owner closed: nothing left in it and no agent. */
export function isClosed(h: VaultHoldings): boolean {
  return h.agent === zeroAddress && h.amounts[0] === 0 && h.amounts[1] === 0;
}

export interface WithdrawPreview {
  /** What reaches the owner's wallet, [base, quote]: the share of the position and idle tokens, plus fees. */
  amounts: Amounts;
  /** The fees in it, [base, quote]: what the vault sends beyond the share of `totalValue`. Null when not simulated. */
  fees: Amounts | null;
}

/**
 * What `withdraw(shareBps)` would send, simulated as the owner on the chain. When the RPC can't simulate it, the share
 * of the holdings (without fees) is shown instead.
 */
export async function previewWithdraw(
  d: PoolDeployment,
  vault: Hex,
  owner: Hex,
  shareBps: number,
  holdings: Amounts,
  read: ReadCall,
): Promise<WithdrawPreview> {
  const share = shareOf(holdings, shareBps);
  try {
    const out = await read({ from: owner, to: vault, data: withdrawCall(vault, shareBps).data });
    const sent = toScreen(d, decodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "withdraw", data: out }));
    return { amounts: sent, fees: [Math.max(0, sent[0] - share[0]), Math.max(0, sent[1] - share[1])] };
  } catch {
    return { amounts: share, fees: null };
  }
}

export function shareOf(amounts: Amounts, shareBps: number): Amounts {
  return [(amounts[0] * shareBps) / BPS, (amounts[1] * shareBps) / BPS];
}

/** Percent on the slider (1–100) as basis points. */
export function percentBps(percent: number): number {
  return Math.min(BPS, Math.max(1, Math.round(percent * 100)));
}

export function withdrawCall(vault: Hex, shareBps: number): Call {
  if (!(Number.isInteger(shareBps) && shareBps > 0 && shareBps <= BPS)) throw new Error("the share is 1 to 10000 bps");
  return {
    to: vault,
    data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "withdraw", args: [BigInt(shareBps)] }),
  };
}

export function depositCall(d: PoolDeployment, vault: Hex, amounts: Amounts): Call {
  const [amount0, amount1] = poolOrderUnits(d, amounts);
  return {
    to: vault,
    data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "deposit", args: [amount0, amount1] }),
  };
}

export function revokeAgentCall(vault: Hex): Call {
  return {
    to: vault,
    data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "setAgent", args: [zeroAddress] }),
  };
}

/**
 * The other token for an amount typed in one box: the vault's own split now (position plus idle), so the deposit
 * goes into the range as it stands and nothing is left idle. A token the vault holds none of (the price is outside the
 * range) is not needed: null.
 */
export function pairedAmounts(index: 0 | 1, typed: number, holdings: Amounts): Amounts | null {
  const mine = holdings[index];
  const other = holdings[index === 0 ? 1 : 0];
  if (!(mine > 0)) return null;
  const paired = (typed / mine) * other;
  return index === 0 ? [typed, paired] : [paired, typed];
}

/** The largest deposit in the vault's split that both balances cover. */
export function maxDeposit(balances: Amounts, holdings: Amounts): Amounts {
  const [h0, h1] = holdings;
  if (!(h0 > 0) && !(h1 > 0)) return [0, 0];
  if (!(h0 > 0)) return [0, balances[1]];
  if (!(h1 > 0)) return [balances[0], 0];
  const scale = Math.min(balances[0] / h0, balances[1] / h1);
  return [h0 * scale, h1 * scale];
}

/**
 * One transaction of the owner's. `settled`, when there, tells when the chain's RPC shows its effect: a node behind
 * the one that mined an approval still estimates the next `deposit` against the old allowance and fails it.
 */
export interface OwnerStep {
  label: string;
  call: Call;
  settled?: () => Promise<boolean>;
}

const readAllowance = async (read: ReadCall, token: Hex, owner: Hex, spender: Hex) =>
  decodeFunctionResult({
    abi: TOKEN_ABI,
    functionName: "allowance",
    data: await read({
      to: token,
      data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "allowance", args: [owner, spender] }),
    }),
  });

/** The steps of adding [base, quote]: approve each token the vault may not pull yet, then `deposit`. */
export async function depositSteps(
  d: PoolDeployment,
  vault: Hex,
  owner: Hex,
  amounts: Amounts,
  read: ReadCall,
): Promise<OwnerStep[]> {
  const units = screenUnits(d, amounts);
  const tokens = [d.baseToken, d.quoteToken] as const;
  const symbols = [d.baseSymbol, d.quoteSymbol] as const;
  const steps: OwnerStep[] = [];
  for (const i of [0, 1] as const) {
    if (units[i] === 0n) continue;
    const [allowance, balance] = await Promise.all(
      (["allowance", "balanceOf"] as const).map(async (fn) =>
        decodeFunctionResult({
          abi: TOKEN_ABI,
          functionName: fn,
          data: await read({
            to: tokens[i],
            data:
              fn === "allowance"
                ? encodeFunctionData({ abi: TOKEN_ABI, functionName: fn, args: [owner, vault] })
                : encodeFunctionData({ abi: TOKEN_ABI, functionName: fn, args: [owner] }),
          }),
        }),
      ),
    );
    // MAX on screen is the balance as a float: a few wei over it is the wallet's whole balance, not more.
    if (balance !== undefined && units[i] > balance && units[i] - balance <= units[i] / 1_000_000_000n)
      units[i] = balance;
    if ((allowance ?? 0n) < units[i]) {
      const need = units[i];
      steps.push({
        label: `Approve ${symbols[i]}`,
        call: approveCall(tokens[i], vault, need),
        settled: async () => (await readAllowance(read, tokens[i], owner, vault)) >= need,
      });
    }
  }
  const [amount0, amount1] = baseIsToken0(d) ? units : [units[1], units[0]];
  steps.push({
    label: "Add liquidity",
    call: {
      to: vault,
      data: encodeFunctionData({ abi: VAULT_OWNER_ABI, functionName: "deposit", args: [amount0, amount1] }),
    },
  });
  return steps;
}
