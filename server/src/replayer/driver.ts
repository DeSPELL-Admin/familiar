import type { ChainKey } from "@familiar/shared";
import {
  type Abi,
  type Account,
  type Address,
  type Chain,
  encodeFunctionData,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { inSenderLane } from "../sender-lane.ts";
import {
  type BaseCurrency,
  MAX_SQRT_PRICE,
  MIN_SQRT_PRICE,
  poolToReferencePrice,
  priceToSqrtPriceX96,
  priceToTick,
  referenceToPoolPrice,
  sqrtPriceX96ToPrice,
  usableTick,
} from "./pool-math.ts";
import {
  decodeSlot0,
  erc20Abi,
  type PoolKey,
  poolIdOf,
  poolLiquiditySlot,
  poolManagerAbi,
  poolModifyLiquidityTestAbi,
  poolStateSlot,
  poolSwapTestAbi,
} from "./v4.ts";

/** One of our pools and the v4 contracts around it. Comes from the deploy output of DES-817 / DES-818. */
export interface PoolConfig {
  chain: ChainKey;
  key: PoolKey;
  decimals0: number;
  decimals1: number;
  /** Which currency is the base of the reference price (tETH in ETH/USD, tHBAR in HBAR/USD). */
  base: BaseCurrency;
  poolManager: Address;
  /** v4-core PoolSwapTest. */
  swapRouter: Address;
  /** v4-core PoolModifyLiquidityTest. */
  liquidityRouter: Address;
}

export interface PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** currency1 per currency0. */
  poolPrice: number;
  /** quote per base, comparable to the reference price. */
  referencePrice: number;
}

export interface SwapPlan {
  zeroForOne: boolean;
  /** Negative: exact input, capped. The swap stops early at the price limit. */
  amountSpecified: bigint;
  sqrtPriceLimitX96: bigint;
}

/**
 * Decides the swap that moves the pool from `current` to `target`, or null when it is already within `deadband`
 * (relative price difference). The price limit is the target itself, so the swap lands on the target unless the
 * input cap runs out first.
 */
export function planSwap(
  current: bigint,
  target: bigint,
  deadband: number,
  maxInput: { currency0: bigint; currency1: bigint },
): SwapPlan | null {
  if (current === 0n) throw new Error("pool is not initialized");
  // Price ratio = (target / current)^2.
  const ratio = (Number(target) / Number(current)) ** 2;
  if (Math.abs(ratio - 1) < deadband) return null;
  // zeroForOne sells currency0 and lowers the price; selling currency1 raises it.
  const zeroForOne = target < current;
  const limit = zeroForOne
    ? target <= MIN_SQRT_PRICE
      ? MIN_SQRT_PRICE + 1n
      : target
    : target >= MAX_SQRT_PRICE
      ? MAX_SQRT_PRICE - 1n
      : target;
  const cap = zeroForOne ? maxInput.currency0 : maxInput.currency1;
  return { zeroForOne, amountSpecified: -cap, sqrtPriceLimitX96: limit };
}

export interface ContractCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
}

export interface StepResult {
  action: "swap" | "skip";
  before: PoolState;
  after?: PoolState;
  txHash?: Hex;
  target: number;
}

export interface PoolDriverOptions {
  pool: PoolConfig;
  publicClient: PublicClient<Transport, Chain>;
  walletClient: WalletClient<Transport, Chain, Account>;
  /** Largest single-swap input per currency, in raw units. */
  maxInput: { currency0: bigint; currency1: bigint };
  /** Relative price difference below which no swap is sent. */
  deadband: number;
  /** Background liquidity to keep in the pool; see `refillIfThin`. */
  refill?: RefillOptions;
}

export interface RefillOptions {
  liquidity: bigint;
  widthFactor: number;
  salt: Hex;
  /** Most refills per process; beyond this the step fails so the follower pauses. Default 3. */
  maxCount?: number;
  /** Least time between refills. Default 10 minutes. */
  cooldownMs?: number;
  now?: () => number;
}

/** Reads one of our v4 pools and swaps it toward a target price with the replayer wallet. */
export class PoolDriver {
  readonly pool: PoolConfig;
  readonly poolId: Hex;
  private readonly publicClient: PublicClient<Transport, Chain>;
  private readonly walletClient: WalletClient<Transport, Chain, Account>;
  private readonly maxInput: { currency0: bigint; currency1: bigint };
  private readonly deadband: number;
  private readonly refill: RefillOptions | undefined;
  private approved = false;
  private refills = 0;
  private lastRefillMs = Number.NEGATIVE_INFINITY;

  constructor(options: PoolDriverOptions) {
    this.pool = options.pool;
    this.poolId = poolIdOf(options.pool.key);
    this.publicClient = options.publicClient;
    this.walletClient = options.walletClient;
    this.maxInput = options.maxInput;
    this.deadband = options.deadband;
    this.refill = options.refill;
  }

  get address(): Address {
    return this.walletClient.account.address;
  }

  async read(): Promise<PoolState> {
    const [slot0Word, liquidityWord] = await Promise.all([
      this.publicClient.readContract({
        address: this.pool.poolManager,
        abi: poolManagerAbi,
        functionName: "extsload",
        args: [poolStateSlot(this.poolId)],
      }),
      this.publicClient.readContract({
        address: this.pool.poolManager,
        abi: poolManagerAbi,
        functionName: "extsload",
        args: [poolLiquiditySlot(this.poolId)],
      }),
    ]);
    const { sqrtPriceX96, tick } = decodeSlot0(slot0Word);
    if (sqrtPriceX96 === 0n) throw new Error(`pool ${this.poolId} is not initialized on ${this.pool.chain}`);
    const poolPrice = sqrtPriceX96ToPrice(sqrtPriceX96, this.pool.decimals0, this.pool.decimals1);
    return {
      sqrtPriceX96,
      tick,
      liquidity: BigInt(liquidityWord),
      poolPrice,
      referencePrice: poolToReferencePrice(poolPrice, this.pool.base),
    };
  }

  /** Approves both routers to pull both pool tokens from the replayer wallet, once. */
  async ensureApprovals(): Promise<Hex[]> {
    const hashes: Hex[] = [];
    for (const token of [this.pool.key.currency0, this.pool.key.currency1]) {
      for (const spender of [this.pool.swapRouter, this.pool.liquidityRouter]) {
        const allowance = await this.publicClient.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [this.address, spender],
        });
        if (allowance > 2n ** 200n) continue;
        hashes.push(
          await this.send({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, 2n ** 256n - 1n] }),
        );
      }
    }
    return hashes;
  }

  /** Reads the pool and plans the swap toward `referencePrice` (quote per base); null plan = within the deadband. */
  async prepare(referencePrice: number): Promise<{ before: PoolState; plan: SwapPlan | null }> {
    const before = await this.read();
    const targetPoolPrice = referenceToPoolPrice(referencePrice, this.pool.base);
    const targetSqrt = priceToSqrtPriceX96(targetPoolPrice, this.pool.decimals0, this.pool.decimals1);
    return { before, plan: planSwap(before.sqrtPriceX96, targetSqrt, this.deadband, this.maxInput) };
  }

  private swapCall(plan: SwapPlan): ContractCall {
    return {
      address: this.pool.swapRouter,
      abi: poolSwapTestAbi,
      functionName: "swap",
      args: [this.pool.key, plan, { takeClaims: false, settleUsingBurn: false }, "0x"],
    };
  }

  private async approveOnce(): Promise<void> {
    if (this.approved) return;
    await this.ensureApprovals();
    this.approved = true;
  }

  /** Runs the swap as a call only; throws the revert reason if it would fail. */
  async simulateSwap(plan: SwapPlan): Promise<void> {
    await this.approveOnce();
    await this.publicClient.simulateContract({ ...this.swapCall(plan), account: this.walletClient.account });
  }

  /** `beforeWrite` runs after the final simulation and right before signing; throw from it to send nothing. */
  async swap(plan: SwapPlan, beforeWrite?: () => void): Promise<Hex> {
    await this.approveOnce();
    return this.send(this.swapCall(plan), beforeWrite);
  }

  /** One replay step: swap toward `referencePrice` (quote per base) unless already within the deadband. */
  async stepTowards(referencePrice: number): Promise<StepResult> {
    const { before, plan } = await this.prepare(referencePrice);
    if (!plan) return { action: "skip", before, target: referencePrice };
    const txHash = await this.swap(plan);
    return { action: "swap", before, after: await this.read(), txHash, target: referencePrice };
  }

  /**
   * Adds wide background liquidity around the current price: `widthFactor` 4 means from price/4 to price*4.
   * The position belongs to the liquidity router keyed by `salt`; the replayer wallet pays the tokens.
   */
  async addBackgroundLiquidity(
    liquidity: bigint,
    widthFactor: number,
    salt: Hex,
    beforeWrite?: () => void,
  ): Promise<{ txHash: Hex; tickLower: number; tickUpper: number }> {
    const { poolPrice } = await this.read();
    const spacing = this.pool.key.tickSpacing;
    const tickLower = usableTick(
      priceToTick(poolPrice / widthFactor, this.pool.decimals0, this.pool.decimals1),
      spacing,
    );
    const tickUpper =
      usableTick(priceToTick(poolPrice * widthFactor, this.pool.decimals0, this.pool.decimals1), spacing) + spacing;
    const txHash = await this.send(
      {
        address: this.pool.liquidityRouter,
        abi: poolModifyLiquidityTestAbi,
        functionName: "modifyLiquidity",
        args: [this.pool.key, { tickLower, tickUpper, liquidityDelta: liquidity, salt }, "0x"],
      },
      beforeWrite,
    );
    return { txHash, tickLower, tickUpper };
  }

  /**
   * The background position sits in the shared test router, so anyone can remove it, and it also stops counting once
   * the price leaves its range. When the pool's in-range liquidity is under half the configured amount, this adds the
   * configured amount again around the current price. Returns undefined when nothing was needed.
   */
  async refillIfThin(): Promise<{ before: bigint; txHash: Hex } | undefined> {
    if (!this.refill) return undefined;
    const { liquidity } = await this.read();
    if (liquidity * 2n >= this.refill.liquidity) return undefined;
    // Someone removing the position on repeat would otherwise pull the wallet's tokens out one refill at a time.
    const maxCount = this.refill.maxCount ?? 3;
    if (this.refills >= maxCount) {
      throw new Error(`background liquidity refill limit reached (${maxCount} since start); check who removes it`);
    }
    const now = this.refill.now ?? Date.now;
    if (now() - this.lastRefillMs < (this.refill.cooldownMs ?? 10 * 60_000)) return undefined;
    await this.approveOnce();
    // Counted once the refill is prepared and about to be signed, so RPC failures before that do not use up the limit.
    let counted = false;
    const { txHash } = await this.addBackgroundLiquidity(
      this.refill.liquidity,
      this.refill.widthFactor,
      this.refill.salt,
      () => {
        if (counted) return;
        counted = true;
        this.refills += 1;
        this.lastRefillMs = now();
      },
    );
    return { before: liquidity, txHash };
  }

  /**
   * Simulates first so a revert costs nothing, checks the RPC serves the configured chain, prepares the transaction
   * (gas, nonce, fees), signs it locally and sends it from the replayer wallet, and waits for the receipt.
   * `beforeWrite` runs after preparing and again after signing, each time right before the next step, and no RPC call
   * sits between its first check and the broadcast (viem's `walletClient.signTransaction` would ask the RPC for the
   * chain id there), so a slow RPC cannot carry an expired price past it; throw from it to send nothing.
   */
  async send(call: ContractCall, beforeWrite?: () => void): Promise<Hex> {
    const { account, chain } = this.walletClient;
    const local = account as Partial<LocalAccount>;
    const signTransaction = local.signTransaction?.bind(local);
    if (!signTransaction)
      throw new Error("the replayer wallet must be a local account (a private key), so it signs without the RPC");
    await this.publicClient.simulateContract({ ...call, account });
    // The scorer may send from this key too: one transaction at a time, from its nonce to its receipt.
    return inSenderLane(chain.id, account.address, async () => {
      const rpcChainId = await this.walletClient.getChainId();
      if (rpcChainId !== chain.id) {
        throw new Error(`the RPC serves chain ${rpcChainId}, not ${chain.id} (${this.pool.chain}); nothing was sent`);
      }
      const prepared = await this.walletClient.prepareTransactionRequest({
        account,
        chain,
        to: call.address,
        data: encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args }),
        ...(call.value === undefined ? {} : { value: call.value }),
      });
      beforeWrite?.();
      const { account: _account, chain: _chain, ...transaction } = prepared;
      const serializedTransaction = await signTransaction(
        // biome-ignore lint/suspicious/noExplicitAny: the prepared request is exactly what a local account signs; viem's generics do not line up here.
        { ...transaction, chainId: chain.id } as any,
        { serializer: chain.serializers?.transaction },
      );
      beforeWrite?.();
      const hash = await this.walletClient.sendRawTransaction({ serializedTransaction });
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted on ${this.pool.chain}`);
      return hash;
    });
  }
}
