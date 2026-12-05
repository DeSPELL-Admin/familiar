/**
 * Price replayer (DES-821). Testnet pools have no outside trades, so the replayer wallet trades in our own pools to
 * move their prices (decision dec-2026-12-03-020):
 *   - Unichain Sepolia: replays the recorded Unichain mainnet ETH/USDC path, 1 minute of history every 2 seconds.
 *   - Hedera testnet: follows the live Chainlink HBAR/USD feed on Hedera (an on-chain push oracle, read each step).
 * Every fee our pools earn comes from these replayer trades.
 */
import type { ChainKey, ReplayerChainStatus } from "@familiar/shared";
import {
  type Address,
  type Chain,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  isAddress,
  isHex,
  type PublicClient,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { rpcTransport } from "../rpc-transport.ts";
import { DEFAULT_SPEED, ReplayClock, realizedVolatility, WEEK_MINUTES } from "./clock.ts";
import { type PoolConfig, PoolDriver, type RefillOptions } from "./driver.ts";
import { CHAINLINK_HBAR_USD_HEDERA_TESTNET, ChainlinkFeed } from "./feeds.ts";
import { type Follower, HistoryFollower, LiveFeedFollower, type Log, runEvery, shortError } from "./followers.ts";
import type { BaseCurrency } from "./pool-math.ts";
import { loadRecord, type PriceRecord } from "./record.ts";
import { BACKGROUND_SALT, BACKGROUND_WIDTH, erc20Abi, type PoolKey, parseLiquidityAmount, poolIdOf } from "./v4.ts";

/** Chain definition without OP-stack formatters, so both chains share the plain client types the driver uses. */
function plainChain(chain: Chain): Chain {
  return defineChain({ id: chain.id, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls });
}

export const RECORD_PATH = new URL("../../data/unichain-eth-usdc-1m.csv", import.meta.url);

/**
 * One of our pools as configured in UNICHAIN_REPLAY_POOL / HEDERA_REPLAY_POOL (one line of JSON). Two shapes are
 * accepted:
 *   - the pool deploy record `contracts/deployments/<chainId>.json` (DES-817 / DES-818) as is: baseToken, quoteToken,
 *     hook, fee, tickSpacing, poolManager, swapRouter, modifyLiquidityRouter, poolId;
 *   - an explicit PoolKey: currency0, currency1, hooks, fee, tickSpacing, base, poolManager, swapRouter,
 *     liquidityRouter.
 * Token decimals are read from the chain unless given (decimals0, decimals1). maxInput0 / maxInput1 (raw units,
 * decimal strings) cap a single swap; default 1,000,000 whole tokens.
 */
export interface PoolSpec {
  chain: ChainKey;
  key: PoolKey;
  base: BaseCurrency;
  poolManager: Address;
  swapRouter: Address;
  liquidityRouter: Address;
  decimals0?: number;
  decimals1?: number;
  maxInput0?: bigint;
  maxInput1?: bigint;
  /** From the deploy record; checked against the PoolId computed from the key. */
  poolId?: Hex;
}

export interface ChainSettings {
  rpcUrl: string;
  spec: PoolSpec;
  /** *_REPLAY_BACKGROUND_LIQUIDITY: background liquidity the replayer keeps topped up (unset = no refill). */
  background?: bigint;
}

export interface ReplayerSettings {
  enabled: boolean;
  /** Set when the env could not be read; the replayer then stays off and says why, but the server still starts. */
  error?: string;
  privateKey?: Hex;
  unichain?: ChainSettings;
  hedera?: ChainSettings;
  /** Chainlink HBAR/USD proxy the Hedera pool follows (HEDERA_CHAINLINK_FEED, default the Hedera testnet feed). */
  hederaFeed: Address;
  /** Recorded seconds per wall-clock second on Unichain. */
  speed: number;
  /** Wall-clock start of the Unichain replay. Fixing it keeps the replay position across restarts. */
  startedAtMs: number;
  unichainIntervalMs: number;
  hederaIntervalMs: number;
  unichainDeadband: number;
  /**
   * How far the Hedera pool may sit off the reference before the driver swaps it back. Default 2% (DES-828): small
   * gaps cost a testnet swap each and wake nobody, so they are left alone.
   */
  hederaDeadband: number;
}

function address(value: unknown, name: string): Address {
  if (typeof value !== "string" || !isAddress(value)) throw new Error(`${name} must be an address`);
  return value;
}

function integer(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
}

/** Largest single-swap input: v4 settles balance deltas as int128. */
export const MAX_SWAP_INPUT = 2n ** 127n - 1n;

function positiveRaw(value: unknown, name: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value) || BigInt(value) === 0n) {
    throw new Error(`${name} must be a positive integer as a decimal string`);
  }
  if (BigInt(value) > MAX_SWAP_INPUT) throw new Error(`${name} must be at most 2^127 - 1`);
  return BigInt(value);
}

export function parsePoolSpec(chain: ChainKey, raw: string | undefined, name: string): PoolSpec | undefined {
  if (!raw?.trim()) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null) throw new Error(`${name} must be a JSON object`);
  const fee = integer(value.fee, `${name}.fee`);
  const tickSpacing = integer(value.tickSpacing, `${name}.tickSpacing`);
  let currency0: Address;
  let currency1: Address;
  let base: BaseCurrency;
  let hooks: Address;
  let liquidityRouter: Address;
  if (value.baseToken !== undefined) {
    // Deploy record shape.
    const baseToken = address(value.baseToken, `${name}.baseToken`);
    const quoteToken = address(value.quoteToken, `${name}.quoteToken`);
    const baseFirst = BigInt(baseToken) < BigInt(quoteToken);
    [currency0, currency1] = baseFirst ? [baseToken, quoteToken] : [quoteToken, baseToken];
    base = baseFirst ? "currency0" : "currency1";
    hooks = address(value.hook, `${name}.hook`);
    liquidityRouter = address(value.modifyLiquidityRouter, `${name}.modifyLiquidityRouter`);
  } else {
    currency0 = address(value.currency0, `${name}.currency0`);
    currency1 = address(value.currency1, `${name}.currency1`);
    if (BigInt(currency0) >= BigInt(currency1)) throw new Error(`${name}: currency0 must sort below currency1`);
    if (value.base !== "currency0" && value.base !== "currency1") {
      throw new Error(`${name}.base must be currency0 or currency1`);
    }
    base = value.base;
    hooks = address(value.hooks, `${name}.hooks`);
    liquidityRouter = address(value.liquidityRouter, `${name}.liquidityRouter`);
  }
  const spec: PoolSpec = {
    chain,
    key: { currency0, currency1, fee, tickSpacing, hooks },
    base,
    poolManager: address(value.poolManager, `${name}.poolManager`),
    swapRouter: address(value.swapRouter, `${name}.swapRouter`),
    liquidityRouter,
  };
  if (value.decimals0 !== undefined) spec.decimals0 = integer(value.decimals0, `${name}.decimals0`);
  if (value.decimals1 !== undefined) spec.decimals1 = integer(value.decimals1, `${name}.decimals1`);
  const max0 = positiveRaw(value.maxInput0, `${name}.maxInput0`);
  const max1 = positiveRaw(value.maxInput1, `${name}.maxInput1`);
  if (max0 !== undefined) spec.maxInput0 = max0;
  if (max1 !== undefined) spec.maxInput1 = max1;
  if (value.poolId !== undefined) {
    if (typeof value.poolId !== "string" || !isHex(value.poolId) || value.poolId.length !== 66) {
      throw new Error(`${name}.poolId must be a bytes32 hex string`);
    }
    const computed = poolIdOf(spec.key);
    if (computed.toLowerCase() !== value.poolId.toLowerCase()) {
      throw new Error(`${name}.poolId ${value.poolId} does not match the pool key (computed ${computed})`);
    }
    spec.poolId = value.poolId as Hex;
  }
  return spec;
}

/** Fills in token decimals from the chain and default swap caps. */
function refillOptions(background: bigint | undefined): { refill?: RefillOptions } {
  return background ? { refill: { liquidity: background, widthFactor: BACKGROUND_WIDTH, salt: BACKGROUND_SALT } } : {};
}

/** 1,000,000 whole tokens, capped at what one swap can carry. */
function defaultMaxInput(decimals: number): bigint {
  const million = 10n ** BigInt(decimals + 6);
  return million < MAX_SWAP_INPUT ? million : MAX_SWAP_INPUT;
}

export async function resolvePool(
  publicClient: PublicClient<Transport, Chain>,
  spec: PoolSpec,
): Promise<{ pool: PoolConfig; maxInput: { currency0: bigint; currency1: bigint } }> {
  const readDecimals = (token: Address) =>
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
  const decimals0 = spec.decimals0 ?? (await readDecimals(spec.key.currency0));
  const decimals1 = spec.decimals1 ?? (await readDecimals(spec.key.currency1));
  const pool: PoolConfig = {
    chain: spec.chain,
    key: spec.key,
    decimals0,
    decimals1,
    base: spec.base,
    poolManager: spec.poolManager,
    swapRouter: spec.swapRouter,
    liquidityRouter: spec.liquidityRouter,
  };
  const maxInput = {
    currency0: spec.maxInput0 ?? defaultMaxInput(decimals0),
    currency1: spec.maxInput1 ?? defaultMaxInput(decimals1),
  };
  return { pool, maxInput };
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return value;
}

/** Reads replayer settings. Empty values count as unset (env files copied from .env.example carry `NAME=`). */
export function loadReplayerSettings(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): ReplayerSettings {
  const key = env.REPLAYER_PRIVATE_KEY?.trim();
  // Checked here so a malformed key turns the replayer off instead of throwing when the account is created.
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error("REPLAYER_PRIVATE_KEY must be 32 bytes of 0x-prefixed hex");
  if (key) {
    try {
      privateKeyToAccount(key as Hex);
    } catch {
      // The library error may echo the key; say only what is wrong with it.
      throw new Error("REPLAYER_PRIVATE_KEY is not a valid secp256k1 private key");
    }
  }
  const unichainPool = parsePoolSpec("unichain-sepolia", env.UNICHAIN_REPLAY_POOL, "UNICHAIN_REPLAY_POOL");
  const hederaPool = parsePoolSpec("hedera-testnet", env.HEDERA_REPLAY_POOL, "HEDERA_REPLAY_POOL");
  const startedAt = env.REPLAY_STARTED_AT?.trim();
  const startedAtMs = startedAt ? Date.parse(startedAt) : nowMs;
  if (Number.isNaN(startedAtMs)) throw new Error(`REPLAY_STARTED_AT must be an ISO-8601 time, got "${startedAt}"`);
  const unichainRpc = env.UNICHAIN_SEPOLIA_RPC_URL?.trim() || unichainSepolia.rpcUrls.default.http[0];
  const hederaRpc = env.HEDERA_RPC_URL?.trim() || hederaTestnet.rpcUrls.default.http[0];
  const settings: ReplayerSettings = {
    enabled: env.REPLAYER_ENABLED?.trim() === "true",
    speed: numberEnv(env, "REPLAY_SPEED", DEFAULT_SPEED),
    startedAtMs,
    unichainIntervalMs: numberEnv(env, "UNICHAIN_REPLAY_INTERVAL_SECONDS", 2) * 1000,
    hederaIntervalMs: numberEnv(env, "HEDERA_REPLAY_INTERVAL_SECONDS", 60) * 1000,
    unichainDeadband: numberEnv(env, "UNICHAIN_REPLAY_DEADBAND", 0.0005),
    hederaDeadband: numberEnv(env, "HEDERA_REPLAY_DEADBAND", 0.02),
    hederaFeed: env.HEDERA_CHAINLINK_FEED?.trim()
      ? address(env.HEDERA_CHAINLINK_FEED.trim(), "HEDERA_CHAINLINK_FEED")
      : CHAINLINK_HBAR_USD_HEDERA_TESTNET,
  };
  if (key) settings.privateKey = key as Hex;
  const background = (name: string) => {
    const raw = env[name]?.trim();
    return raw ? { background: parseLiquidityAmount(raw, name) } : {};
  };
  if (unichainPool && unichainRpc) {
    settings.unichain = {
      rpcUrl: unichainRpc,
      spec: unichainPool,
      ...background("UNICHAIN_REPLAY_BACKGROUND_LIQUIDITY"),
    };
  }
  if (hederaPool && hederaRpc) {
    settings.hedera = { rpcUrl: hederaRpc, spec: hederaPool, ...background("HEDERA_REPLAY_BACKGROUND_LIQUIDITY") };
  }
  return settings;
}

/** Like loadReplayerSettings, but a bad value turns the replayer off with the reason instead of stopping the server. */
export function loadReplayerSettingsOrOff(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): ReplayerSettings {
  try {
    return loadReplayerSettings(env, nowMs);
  } catch (error) {
    return { ...loadReplayerSettings({}, nowMs), error: (error as Error).message };
  }
}

export interface ReferenceHistory {
  source: "mainnet-replay";
  /** One close per minute, oldest first; `at` is the original mainnet minute. */
  points: { at: string; price: number }[];
  volatility24h: number;
  volatility7d: number;
}

/** The running replayer: two followers plus the Unichain clock, which agents read for 7-day price and volatility. */
export class Replayer {
  readonly clock: ReplayClock;
  private readonly followers = new Map<ChainKey, Follower>();
  private readonly off = new Map<ChainKey, string>();
  private readonly controller = new AbortController();
  private readonly loops: Promise<void>[] = [];

  private readonly settings: ReplayerSettings;
  private readonly logFor: (chain: ChainKey) => Log;

  constructor(
    settings: ReplayerSettings,
    record: PriceRecord = loadRecord(RECORD_PATH),
    logFor: (chain: ChainKey) => Log = (chain) => (message) => console.log(`[replayer:${chain}] ${message}`),
  ) {
    this.settings = settings;
    this.logFor = logFor;
    this.clock = new ReplayClock({ record, startedAtMs: settings.startedAtMs, speed: settings.speed });
  }

  /** Starts whatever the settings allow; a chain without settings is reported as off with the reason. */
  start(): void {
    const { settings } = this;
    const why = settings.error
      ? `invalid replayer settings: ${settings.error}`
      : !settings.enabled
        ? "REPLAYER_ENABLED is not true"
        : !settings.privateKey
          ? "REPLAYER_PRIVATE_KEY is not set"
          : undefined;
    if (why) {
      this.off.set("unichain-sepolia", why);
      this.off.set("hedera-testnet", why);
      return;
    }
    const account = privateKeyToAccount(settings.privateKey as Hex);

    if (settings.unichain) {
      const { rpcUrl, spec, background } = settings.unichain;
      this.launch("unichain-sepolia", settings.unichainIntervalMs, async () => {
        const transport = rpcTransport(rpcUrl);
        const publicClient = createPublicClient({ chain: plainChain(unichainSepolia), transport });
        const walletClient = createWalletClient({ chain: plainChain(unichainSepolia), transport, account });
        const { pool, maxInput } = await resolvePool(publicClient, spec);
        const driver = new PoolDriver({
          pool,
          publicClient,
          walletClient,
          maxInput,
          deadband: settings.unichainDeadband,
          ...refillOptions(background),
        });
        return new HistoryFollower({ driver, clock: this.clock, log: this.logFor("unichain-sepolia") });
      });
    } else {
      this.off.set("unichain-sepolia", "UNICHAIN_REPLAY_POOL is not set");
    }

    if (settings.hedera) {
      const { rpcUrl, spec, background } = settings.hedera;
      this.launch("hedera-testnet", settings.hederaIntervalMs, async () => {
        const transport = rpcTransport(rpcUrl);
        const publicClient = createPublicClient({ chain: plainChain(hederaTestnet), transport });
        const walletClient = createWalletClient({ chain: plainChain(hederaTestnet), transport, account });
        const { pool, maxInput } = await resolvePool(publicClient, spec);
        const driver = new PoolDriver({
          pool,
          publicClient,
          walletClient,
          maxInput,
          deadband: settings.hederaDeadband,
          ...refillOptions(background),
        });
        return new LiveFeedFollower({
          driver,
          feed: new ChainlinkFeed({ publicClient, address: settings.hederaFeed }),
          log: this.logFor("hedera-testnet"),
        });
      });
    } else {
      this.off.set("hedera-testnet", "HEDERA_REPLAY_POOL is not set");
    }
  }

  /** Builds the chain's follower (reading token decimals), retrying each interval until it works, then steps it. */
  private launch(chain: ChainKey, intervalMs: number, build: () => Promise<Follower>): void {
    const log = this.logFor(chain);
    this.off.set(chain, "starting: reading the pool");
    log(`started, one step every ${intervalMs / 1000} s`);
    let follower: Follower | undefined;
    this.loops.push(
      runEvery(
        intervalMs,
        async () => {
          try {
            if (!follower) {
              follower = await build();
              this.followers.set(chain, follower);
              this.off.delete(chain);
            }
            await follower.step();
          } catch (error) {
            const reason = `${follower ? "step crashed" : "could not read the pool"}: ${shortError(error)}`;
            if (!follower) this.off.set(chain, reason);
            log(reason);
          }
        },
        this.controller.signal,
      ),
    );
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await Promise.all(this.loops);
  }

  status(): ReplayerChainStatus[] {
    const now = new Date().toISOString();
    return (["unichain-sepolia", "hedera-testnet"] as const).map(
      (chain) =>
        this.followers.get(chain)?.status ?? {
          chain,
          state: "off",
          reason: this.off.get(chain) ?? "not started",
          updatedAt: now,
        },
    );
  }

  /** Unichain reference history up to the minute playing now (default 7 days), with realized volatility. */
  unichainHistory(minutes = WEEK_MINUTES, nowMs = Date.now()): ReferenceHistory {
    const week = this.clock.historyAt(nowMs, WEEK_MINUTES).map((point) => point.price);
    return {
      source: "mainnet-replay",
      points: this.clock.historyAt(nowMs, minutes).map((point) => ({
        at: new Date(point.sourceMinute * 1000).toISOString(),
        price: point.price,
      })),
      volatility24h: realizedVolatility(week.slice(-24 * 60)),
      volatility7d: realizedVolatility(week),
    };
  }
}
