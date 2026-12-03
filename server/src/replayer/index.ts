/**
 * Price replayer (DES-821). Testnet pools have no outside trades, so the replayer wallet trades in our own pools to
 * move their prices (decision dec-2026-12-03-020):
 *   - Unichain Sepolia: replays the recorded Unichain mainnet ETH/USDC path, 1 minute of history every 2 seconds.
 *   - Hedera testnet: follows live Pyth HBAR/USD, posting each Pyth update on-chain right before the swap.
 * Every fee our pools earn comes from these replayer trades.
 */
import type { ChainKey, ReplayerChainStatus } from "@familiar/shared";
import {
  type Chain,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  isAddress,
  isHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { DEFAULT_SPEED, ReplayClock, realizedVolatility, WEEK_MINUTES } from "./clock.ts";
import { type PoolConfig, PoolDriver } from "./driver.ts";
import { type Follower, HistoryFollower, type Log, PythFollower, runEvery } from "./followers.ts";
import { HermesClient, PYTH_FEEDS, PYTH_HEDERA_TESTNET } from "./pyth.ts";
import { loadRecord, type PriceRecord } from "./record.ts";

/** Chain definition without OP-stack formatters, so both chains share the plain client types the driver uses. */
function plainChain(chain: Chain): Chain {
  return defineChain({ id: chain.id, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls });
}

export const RECORD_PATH = new URL("../../data/unichain-eth-usdc-1m.csv", import.meta.url);

/** Pool settings as JSON in UNICHAIN_REPLAY_POOL / HEDERA_REPLAY_POOL (addresses from the DES-817 / DES-818 deploys). */
interface PoolEnv {
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
  decimals0: number;
  decimals1: number;
  base: "currency0" | "currency1";
  poolManager: string;
  swapRouter: string;
  liquidityRouter: string;
  /** Largest single-swap input in raw units (decimal strings). Default: 1,000,000 whole tokens. */
  maxInput0?: string;
  maxInput1?: string;
}

export interface ReplayerSettings {
  enabled: boolean;
  /** Set when the env could not be read; the replayer then stays off and says why, but the server still starts. */
  error?: string;
  privateKey?: Hex;
  unichain?: { rpcUrl: string; pool: PoolConfig; maxInput: { currency0: bigint; currency1: bigint } };
  hedera?: { rpcUrl: string; pool: PoolConfig; maxInput: { currency0: bigint; currency1: bigint } };
  hermesUrl?: string;
  pythApiKey?: string;
  /** Recorded seconds per wall-clock second on Unichain. */
  speed: number;
  /** Wall-clock start of the Unichain replay. Fixing it keeps the replay position across restarts. */
  startedAtMs: number;
  unichainIntervalMs: number;
  hederaIntervalMs: number;
  unichainDeadband: number;
  hederaDeadband: number;
}

function parsePool(
  chain: ChainKey,
  raw: string | undefined,
  name: string,
): { pool: PoolConfig; maxInput: { currency0: bigint; currency1: bigint } } | undefined {
  if (!raw?.trim()) return undefined;
  let value: PoolEnv;
  try {
    value = JSON.parse(raw) as PoolEnv;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  for (const field of ["currency0", "currency1", "hooks", "poolManager", "swapRouter", "liquidityRouter"] as const) {
    if (!isAddress(value[field] ?? "")) throw new Error(`${name}.${field} must be an address`);
  }
  if (value.base !== "currency0" && value.base !== "currency1")
    throw new Error(`${name}.base must be currency0 or currency1`);
  for (const field of ["fee", "tickSpacing", "decimals0", "decimals1"] as const) {
    if (!Number.isInteger(value[field])) throw new Error(`${name}.${field} must be an integer`);
  }
  const pool: PoolConfig = {
    chain,
    key: {
      currency0: value.currency0 as Hex,
      currency1: value.currency1 as Hex,
      fee: value.fee,
      tickSpacing: value.tickSpacing,
      hooks: value.hooks as Hex,
    },
    decimals0: value.decimals0,
    decimals1: value.decimals1,
    base: value.base,
    poolManager: value.poolManager as Hex,
    swapRouter: value.swapRouter as Hex,
    liquidityRouter: value.liquidityRouter as Hex,
  };
  const maxInput = {
    currency0: BigInt(value.maxInput0 ?? 10n ** BigInt(value.decimals0 + 6)),
    currency1: BigInt(value.maxInput1 ?? 10n ** BigInt(value.decimals1 + 6)),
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
  if (key && !isHex(key, { strict: true })) throw new Error("REPLAYER_PRIVATE_KEY must be 0x-prefixed hex");
  const unichainPool = parsePool("unichain-sepolia", env.UNICHAIN_REPLAY_POOL, "UNICHAIN_REPLAY_POOL");
  const hederaPool = parsePool("hedera-testnet", env.HEDERA_REPLAY_POOL, "HEDERA_REPLAY_POOL");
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
    hederaDeadband: numberEnv(env, "HEDERA_REPLAY_DEADBAND", 0.002),
  };
  if (key) settings.privateKey = key as Hex;
  if (unichainPool && unichainRpc) settings.unichain = { rpcUrl: unichainRpc, ...unichainPool };
  if (hederaPool && hederaRpc) settings.hedera = { rpcUrl: hederaRpc, ...hederaPool };
  if (env.PYTH_HERMES_URL?.trim()) settings.hermesUrl = env.PYTH_HERMES_URL.trim();
  if (env.PYTH_API_KEY?.trim()) settings.pythApiKey = env.PYTH_API_KEY.trim();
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
      const transport = http(settings.unichain.rpcUrl);
      const publicClient = createPublicClient({ chain: plainChain(unichainSepolia), transport });
      const walletClient = createWalletClient({ chain: plainChain(unichainSepolia), transport, account });
      const driver = new PoolDriver({
        pool: settings.unichain.pool,
        publicClient,
        walletClient,
        maxInput: settings.unichain.maxInput,
        deadband: settings.unichainDeadband,
      });
      const follower = new HistoryFollower({ driver, clock: this.clock, log: this.logFor("unichain-sepolia") });
      this.launch(follower, settings.unichainIntervalMs);
    } else {
      this.off.set("unichain-sepolia", "UNICHAIN_REPLAY_POOL is not set");
    }

    if (settings.hedera) {
      const transport = http(settings.hedera.rpcUrl);
      const publicClient = createPublicClient({ chain: plainChain(hederaTestnet), transport });
      const walletClient = createWalletClient({ chain: plainChain(hederaTestnet), transport, account });
      const driver = new PoolDriver({
        pool: settings.hedera.pool,
        publicClient,
        walletClient,
        maxInput: settings.hedera.maxInput,
        deadband: settings.hederaDeadband,
      });
      const follower = new PythFollower({
        driver,
        publicClient,
        hermes: new HermesClient({ baseUrl: settings.hermesUrl, apiKey: settings.pythApiKey }),
        feedId: PYTH_FEEDS["HBAR/USD"],
        pyth: PYTH_HEDERA_TESTNET,
        feeValueScale: 10n ** 10n,
        log: this.logFor("hedera-testnet"),
      });
      this.launch(follower, settings.hederaIntervalMs);
    } else {
      this.off.set("hedera-testnet", "HEDERA_REPLAY_POOL is not set");
    }
  }

  private launch(follower: Follower, intervalMs: number): void {
    this.followers.set(follower.status.chain, follower);
    const log = this.logFor(follower.status.chain);
    log(`started, one step every ${intervalMs / 1000} s`);
    this.loops.push(
      runEvery(
        intervalMs,
        async () => {
          try {
            await follower.step();
          } catch (error) {
            log(`step crashed: ${(error as Error).message}`);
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
