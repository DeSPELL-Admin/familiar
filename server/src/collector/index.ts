/**
 * Collector, pool snapshots, wake check and meeting queue (DES-825): the always-on deterministic pipeline in front of
 * the agent council. Read-only: it holds no keys and sends no transactions.
 *
 *   one log feed per chain -> pool state + swap history -> PoolSnapshot (hash) -> wake check every minute -> queue
 *
 * The pools are our two pools from the deploy records (the same *_REPLAY_POOL lines the replayer uses), so the
 * hackathon allow-list is exactly them.
 */
import type { ChainKey, Hex, PoolSnapshot, ReferencePrice } from "@familiar/shared";
import { type Address, type Chain, createPublicClient, defineChain, formatLog, isAddress, toHex } from "viem";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import type { HourlyBar } from "../agents/ports.ts";
import { DEFAULT_SPEED, type ReplayClock } from "../replayer/clock.ts";
import { runEvery, shortError } from "../replayer/followers.ts";
import { type PoolSpec, parsePoolSpec } from "../replayer/index.ts";
import { erc20Abi, poolIdOf } from "../replayer/v4.ts";
import { rpcTransport } from "../rpc-transport.ts";
import {
  ChainCollector,
  type CollectorStatus,
  type PoolPath,
  type ReferenceSource,
  type WatchedPool,
} from "./collector.ts";
import { HOUR_MS } from "./history.ts";
import {
  type LogClient,
  type LogFilter,
  type LogSource,
  MirrorLogSource,
  poolSwapFilter,
  RpcLogSource,
  vaultCreatedFilter,
} from "./logs.ts";
import { type MeetingJob, MeetingQueue } from "./queue.ts";
import { type WakeLogRecord, WakeLoop, type WakeLoopOptions, type WatchedChain } from "./watcher.ts";

export const DEFAULT_MIRROR_NODE_URL = "https://testnet.mirrornode.hedera.com";

export interface CollectorChainSettings {
  chain: ChainKey;
  rpcUrl: string;
  spec: PoolSpec;
  factory?: Address;
  vaults: Address[];
  /** Hedera only. */
  mirrorUrl?: string;
  pollMs: number;
  /** Pool time per wall-clock time (replay speed on Unichain, 1 on Hedera). */
  timeScale: number;
}

export interface CollectorSettings {
  /** Chains with a configured pool. */
  chains: CollectorChainSettings[];
  /** Chains left off and why. */
  off: Partial<Record<ChainKey, string>>;
  wakeIntervalMs: number;
  concurrency: number;
  /** Swap history the first log read backfills, in pool hours (24: enough for volatility24h at once). */
  lookbackPoolHours: number;
  /**
   * Most vaults learned from the factory per chain. Anyone can create a vault, and each watched vault costs reads every
   * minute and possibly LLM meetings, so vaults past the cap are logged and left out. Configured vaults (*_VAULTS and
   * the deploy record's demoVault) are always watched.
   */
  maxVaults: number;
  /** How far back, in wall hours, the factory's VaultCreated logs are scanned after a start (default 72). */
  vaultLookbackHours: number;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return value;
}

function addressList(env: NodeJS.ProcessEnv, name: string): Address[] {
  const raw = env[name]?.trim();
  if (!raw) return [];
  return raw.split(",").map((part) => {
    const value = part.trim();
    if (!isAddress(value)) throw new Error(`${name} must be comma-separated addresses, got "${value}"`);
    return value;
  });
}

/** factory and demoVault from a deploy record line (contracts/deployments/<chainId>.json). */
function recordExtras(raw: string | undefined, name: string): { factory?: Address; demoVault?: Address } {
  if (!raw?.trim()) return {};
  const value = JSON.parse(raw) as Record<string, unknown>;
  const out: { factory?: Address; demoVault?: Address } = {};
  for (const key of ["factory", "demoVault"] as const) {
    const v = value[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !isAddress(v)) throw new Error(`${name}.${key} must be an address`);
    out[key] = v;
  }
  return out;
}

/**
 * Reads collector settings. A chain whose pool line is missing or invalid is off with the reason; the server still
 * starts.
 */
export function loadCollectorSettings(env: NodeJS.ProcessEnv = process.env): CollectorSettings {
  try {
    return readCollectorSettings(env);
  } catch (error) {
    // A bad tuning value turns the collector off with the reason; the rest of the server keeps running.
    const reason = `invalid settings: ${(error as Error).message}`;
    return {
      chains: [],
      off: { "unichain-sepolia": reason, "hedera-testnet": reason },
      wakeIntervalMs: 60_000,
      concurrency: 1,
      lookbackPoolHours: 24,
      maxVaults: 0,
      vaultLookbackHours: 0,
    };
  }
}

function url(raw: string, name: string): string {
  try {
    return new URL(raw).toString();
  } catch {
    throw new Error(`${name} is not a URL`);
  }
}

function readCollectorSettings(env: NodeJS.ProcessEnv): CollectorSettings {
  const settings: CollectorSettings = {
    chains: [],
    off: {},
    wakeIntervalMs: positive(env, "WAKE_INTERVAL_SECONDS", 60) * 1000,
    concurrency: Math.floor(positive(env, "MEETING_CONCURRENCY", 2)),
    lookbackPoolHours: positive(env, "COLLECTOR_LOOKBACK_POOL_HOURS", 24),
    maxVaults: Math.floor(positive(env, "COLLECTOR_MAX_VAULTS", 50)),
    vaultLookbackHours: positive(env, "COLLECTOR_VAULT_LOOKBACK_HOURS", 72),
  };
  const speed = positive(env, "REPLAY_SPEED", DEFAULT_SPEED);
  const chains = [
    {
      chain: "unichain-sepolia" as const,
      poolVar: "UNICHAIN_REPLAY_POOL",
      vaultsVar: "UNICHAIN_VAULTS",
      rpcUrl: env.UNICHAIN_SEPOLIA_RPC_URL?.trim() || unichainSepolia.rpcUrls.default.http[0],
      pollMs: positive(env, "UNICHAIN_COLLECTOR_POLL_SECONDS", 2) * 1000,
      timeScale: speed,
    },
    {
      chain: "hedera-testnet" as const,
      poolVar: "HEDERA_REPLAY_POOL",
      vaultsVar: "HEDERA_VAULTS",
      rpcUrl: env.HEDERA_RPC_URL?.trim() || hederaTestnet.rpcUrls.default.http[0],
      mirrorUrl: env.HEDERA_MIRROR_NODE_URL?.trim() || DEFAULT_MIRROR_NODE_URL,
      pollMs: positive(env, "HEDERA_COLLECTOR_POLL_SECONDS", 5) * 1000,
      timeScale: 1,
    },
  ];
  if (env.COLLECTOR_ENABLED?.trim() === "false") {
    for (const c of chains) settings.off[c.chain] = "COLLECTOR_ENABLED is false";
    return settings;
  }
  for (const c of chains) {
    try {
      const spec = parsePoolSpec(c.chain, env[c.poolVar], c.poolVar);
      if (!spec) {
        settings.off[c.chain] = `${c.poolVar} is not set`;
        continue;
      }
      const extras = recordExtras(env[c.poolVar], c.poolVar);
      const vaults = addressList(env, c.vaultsVar);
      if (extras.demoVault) vaults.push(extras.demoVault);
      const entry: CollectorChainSettings = {
        chain: c.chain,
        rpcUrl: url(c.rpcUrl ?? "", c.chain === "unichain-sepolia" ? "UNICHAIN_SEPOLIA_RPC_URL" : "HEDERA_RPC_URL"),
        spec,
        vaults,
        pollMs: c.pollMs,
        timeScale: c.timeScale,
      };
      if (extras.factory) entry.factory = extras.factory;
      if ("mirrorUrl" in c && c.mirrorUrl) entry.mirrorUrl = url(c.mirrorUrl, "HEDERA_MIRROR_NODE_URL");
      settings.chains.push(entry);
    } catch (error) {
      settings.off[c.chain] = `invalid settings: ${(error as Error).message}`;
    }
  }
  return settings;
}

/**
 * Reference prices for snapshots. Unichain: the replay clock's mainnet price, available whether or not the replayer is
 * swapping. Hedera: the live Chainlink HBAR/USD price the replayer follows (read each replayer step).
 */
export function replayerReference(replayer: {
  clock: ReplayClock;
  status(): { chain: ChainKey; reference?: ReferencePrice }[];
}): ReferenceSource {
  return {
    read(chain) {
      if (chain === "unichain-sepolia") {
        const point = replayer.clock.pointAt(Date.now());
        return { source: "mainnet-replay", price: point.price, at: new Date(point.sourceMinute * 1000).toISOString() };
      }
      return replayer.status().find((s) => s.chain === chain)?.reference ?? null;
    },
  };
}

/** Largest eth_getLogs block range: the public Unichain Sepolia RPC refuses more than 1,000. */
const RPC_LOG_RANGE = 1000;

/** The chain's log feed: the Mirror Node on Hedera, `eth_getLogs` in block ranges on Unichain. */
function chainLogSource(
  c: CollectorChainSettings,
  client: ReturnType<typeof createPublicClient>,
  filters: LogFilter[],
  lookbackMs: number,
  perCall: number,
): LogSource {
  return c.mirrorUrl
    ? new MirrorLogSource({
        baseUrl: c.mirrorUrl,
        filters,
        lookbackMs,
        maxPages: perCall,
        label: `mirror ${new URL(c.mirrorUrl).host}`,
      })
    : new RpcLogSource({
        client: logClient(client),
        filters,
        // Unichain blocks are 1 s.
        lookbackBlocks: Math.ceil(lookbackMs / 1000),
        maxRange: RPC_LOG_RANGE,
        maxRangesPerCall: perCall,
        label: `eth_getLogs ${new URL(c.rpcUrl).host}`,
      });
}

/** eth_getLogs with raw topic filters (viem's getLogs only takes event ABIs). */
/** A viem client as the log feed's client (`eth_getLogs` with the topics as given). */
export function logClient(client: ReturnType<typeof createPublicClient>): LogClient {
  return {
    getBlockNumber: () => client.getBlockNumber(),
    getBlock: ({ blockNumber }) => client.getBlock({ blockNumber }),
    getLogs: async ({ address, topics, fromBlock, toBlock }) => {
      const logs = await client.request({
        method: "eth_getLogs",
        params: [{ address, topics, fromBlock: toHex(fromBlock), toBlock: toHex(toBlock) }],
      });
      return (logs as Parameters<typeof formatLog>[0][]).map((log) => formatLog(log));
    },
  };
}

function plainChain(chain: Chain): Chain {
  return defineChain({ id: chain.id, name: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls });
}

export interface CollectorServiceOptions {
  settings: CollectorSettings;
  reference: ReferenceSource;
  /**
   * Runs one meeting for a queued vault. `latest` reads the pool's latest snapshot: call it when the meeting starts,
   * not before (the meeting may first wait for the vault's turn).
   */
  runMeeting: (job: MeetingJob, latest: () => PoolSnapshot | null) => Promise<void>;
  /** A vault's last meeting on the decision log, for the wake loop after a restart (`WakeLoopOptions.lastMeeting`). */
  lastMeeting?: WakeLoopOptions["lastMeeting"];
  /** Extra wake signal sources (`WakeLoopOptions.signals`). */
  signals?: WakeLoopOptions["signals"];
  /** Least ms between a vault's meetings for automatic wakes (`WakeLoopOptions.meetingGapMs`). */
  meetingGapMs?: WakeLoopOptions["meetingGapMs"];
  log?: (scope: string, message: string) => void;
}

export interface CollectorView {
  status(): { chains: CollectorStatus[]; off: Partial<Record<ChainKey, string>> };
  queue(): { running: MeetingJob[]; waiting: MeetingJob[]; next: MeetingJob[] };
  wakeLog(): WakeLogRecord[];
}

/** Builds and runs the collectors, the wake loop and the queue. */
export class CollectorService implements CollectorView {
  readonly #settings: CollectorSettings;
  readonly #collectors: ChainCollector[] = [];
  readonly #clients = new Map<ChainKey, ReturnType<typeof createPublicClient>>();
  readonly #queue: MeetingQueue;
  readonly #wake: WakeLoop;
  readonly #controller = new AbortController();
  readonly #loops: Promise<void>[] = [];
  readonly #log: (scope: string, message: string) => void;
  readonly #reference: ReferenceSource;
  readonly #watched: WatchedChain[] = [];

  constructor(options: CollectorServiceOptions) {
    this.#settings = options.settings;
    this.#reference = options.reference;
    this.#log = options.log ?? ((scope, message) => console.log(`[${scope}] ${message}`));
    let wake: WakeLoop | undefined;
    this.#queue = new MeetingQueue({
      concurrency: options.settings.concurrency,
      log: (m) => this.#log("queue", m),
      run: async (job) => {
        const failed = wake?.meetingStarted(job);
        const collector = this.#collectors.find((c) => c.chain === job.chain);
        try {
          await options.runMeeting(job, () => collector?.snapshot(job.poolId) ?? null);
        } catch (error) {
          failed?.();
          throw error;
        }
      },
    });
    for (const c of options.settings.chains) {
      const viemChain = c.chain === "unichain-sepolia" ? unichainSepolia : hederaTestnet;
      this.#clients.set(
        c.chain,
        createPublicClient({ chain: plainChain(viemChain), transport: rpcTransport(c.rpcUrl) }),
      );
    }
    wake = new WakeLoop({
      chains: this.#watched,
      queue: this.#queue,
      log: (m) => this.#log("wake", m),
      ...(options.lastMeeting ? { lastMeeting: options.lastMeeting } : {}),
      ...(options.signals ? { signals: options.signals } : {}),
      ...(options.meetingGapMs !== undefined ? { meetingGapMs: options.meetingGapMs } : {}),
    });
    this.#wake = wake;
  }

  /**
   * A log feed of the chain's own kind over `filters`, starting `lookbackMs` back: what the scorer reads its past
   * results and the vaults' moves back with after a restart. Null for a chain this collector does not read.
   */
  logSource(chain: ChainKey, filters: LogFilter[], lookbackMs: number): LogSource | null {
    const c = this.#settings.chains.find((x) => x.chain === chain);
    const client = this.#clients.get(chain);
    return c && client ? chainLogSource(c, client, filters, lookbackMs, 50) : null;
  }

  /**
   * The owner's chat meeting for the vault starts now: the wake loop's meeting gap counts it. Returns what to call if
   * that meeting fails, so it does not hold back automatic wakes (`WakeLoop.meetingStarted`).
   */
  meetingStarted(chain: ChainKey, vault: Hex): () => void {
    return this.#wake.meetingStarted({ chain, vault });
  }

  start(): void {
    const s = this.#settings;
    for (const c of s.chains) {
      const client = this.#clients.get(c.chain);
      if (!client) continue;
      const lookbackMs = (s.lookbackPoolHours * HOUR_MS) / c.timeScale;
      const vaultLookbackMs = s.vaultLookbackHours * HOUR_MS;
      const poolId = (c.spec.poolId ?? poolIdOf(c.spec.key)).toLowerCase() as Hex;
      const filters: LogFilter[] = [
        poolSwapFilter(c.spec.poolManager, [poolId]),
        ...(c.factory ? [vaultCreatedFilter(c.factory)] : []),
      ];
      const sourceFor = (filters: LogFilter[], lookback: number, perCall: number): LogSource =>
        chainLogSource(c, client, filters, lookback, perCall);
      const source = sourceFor(filters, lookbackMs, 50);
      // Older vaults, a few ranges or pages per poll so the scan does not crowd the live feed.
      const discovery =
        c.factory && vaultLookbackMs > lookbackMs
          ? sourceFor([vaultCreatedFilter(c.factory)], vaultLookbackMs, 5)
          : undefined;
      const collector = new ChainCollector({
        chain: c.chain,
        poolManager: c.spec.poolManager,
        ...(c.factory ? { factory: c.factory } : {}),
        vaults: c.vaults,
        maxVaults: s.maxVaults,
        source,
        ...(discovery ? { discovery } : {}),
        client,
        reference: this.#reference,
        timeScale: c.timeScale,
        lookbackMs,
        log: (m) => this.#log(`collector:${c.chain}`, m),
      });
      this.#collectors.push(collector);
      this.#watched.push({ collector, client });
      this.#loops.push(
        runEvery(
          c.pollMs,
          async () => {
            try {
              if (!collector.started) {
                await collector.start([await watchedPool(client, c.spec)]);
                return;
              }
              await collector.poll();
            } catch (error) {
              const reason = `${collector.started ? "poll failed" : "could not start"}: ${shortError(error)}`;
              collector.fail(reason);
              this.#log(`collector:${c.chain}`, reason);
            }
          },
          this.#controller.signal,
        ),
      );
    }
    for (const [chain, reason] of Object.entries(s.off)) this.#log(`collector:${chain}`, `off: ${reason}`);
    this.#loops.push(runEvery(s.wakeIntervalMs, () => this.#wake.tick(), this.#controller.signal));
  }

  async stop(): Promise<void> {
    this.#controller.abort();
    await Promise.all(this.#loops);
    await this.#queue.idle();
  }

  status(): { chains: CollectorStatus[]; off: Partial<Record<ChainKey, string>> } {
    return { chains: this.#collectors.map((c) => c.status()), off: { ...this.#settings.off } };
  }

  queue(): { running: MeetingJob[]; waiting: MeetingJob[]; next: MeetingJob[] } {
    return { running: this.#queue.running(), waiting: this.#queue.order(), next: this.#queue.deferred() };
  }

  wakeLog(): WakeLogRecord[] {
    return this.#wake.records();
  }

  /** The council's hourly bars for a pool (`PoolData.hourly`); see `ChainCollector.hourly`. */
  hourly(chain: ChainKey, poolId: Hex, hours: number, atBlock: number): HourlyBar[] {
    const collector = this.#collectors.find((c) => c.chain === chain);
    if (!collector) throw new Error(`no collector on ${chain}`);
    return collector.hourly(poolId, hours, atBlock);
  }

  /** A pool's latest snapshot (the chat's meetings, DES-828); null before the first one. */
  snapshot(chain: ChainKey, poolId: Hex): PoolSnapshot | null {
    return this.#collectors.find((c) => c.chain === chain)?.snapshot(poolId) ?? null;
  }

  /** True when this vault is watched on `chain`: set in `*_VAULTS` or found from the factory's VaultCreated log. */
  watches(chain: ChainKey, vault: Hex): boolean {
    const collector = this.#collectors.find((c) => c.chain === chain);
    return collector?.vaults().some((v) => v.toLowerCase() === vault.toLowerCase()) ?? false;
  }

  /** Every vault watched, on every chain (the goals' measure, DES-932). */
  watched(): { chain: ChainKey; vault: Hex }[] {
    return this.#collectors.flatMap((c) => c.vaults().map((vault) => ({ chain: c.chain, vault: vault as Hex })));
  }

  /** A pool's swaps between two wall-clock times (the scorer's price path, DES-828). */
  swapPath(chain: ChainKey, poolId: Hex, from: number, to: number, afterBlock?: bigint): PoolPath {
    const collector = this.#collectors.find((c) => c.chain === chain);
    if (!collector) return { status: "missing", reason: `no collector on ${chain}` };
    return collector.swapPath(poolId, from, to, afterBlock);
  }
}

/** Token decimals for the pool's two currencies, and the PoolId from its key. */
async function watchedPool(client: ReturnType<typeof createPublicClient>, spec: PoolSpec): Promise<WatchedPool> {
  const decimals = (token: Address) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }) as Promise<number>;
  const [decimals0, decimals1] = await Promise.all([
    spec.decimals0 ?? decimals(spec.key.currency0),
    spec.decimals1 ?? decimals(spec.key.currency1),
  ]);
  return { poolId: (spec.poolId ?? poolIdOf(spec.key)).toLowerCase() as Hex, decimals0, decimals1, base: spec.base };
}
