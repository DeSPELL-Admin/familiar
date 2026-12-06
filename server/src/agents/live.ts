/**
 * The council on the server's real parts (DES-828 wiring). A woken vault's meeting runs here:
 *
 *   collector queue -> meeting runner -> Council.meet -> Kit: executor (move or signature request) + HCS log
 *                                                     -> scorer.observe(meeting, the HCS ref)
 *
 * The ports come from the parts that own them: hourly bars and the reference price from the collector and replayer,
 * vault reads and move simulation from the chain, sends and signature requests from the executor, the public log from
 * `HcsLog`, the owner's "lower my tier" from the scorer. Kit's chat replies reach the owner as the chat route's turns
 * (`chat-turns.ts`); the reply port only logs them.
 *
 * The council is off unless COUNCIL_MODEL is set: each meeting can call the model and send a move from the agent
 * wallet, so turning it on is a choice, not a side effect of a key being present.
 */
import type {
  ChainKey,
  CouncilDecision,
  GoalRecord,
  Hex,
  MeetingRecord,
  PoolSnapshot,
  SignatureRequestDraft,
  Tier,
  WakeReason,
} from "@familiar/shared";
import { isTier } from "@familiar/shared";
import { type Chain, createPublicClient, type PublicClient, type Transport } from "viem";
import { councilPaused, readVault as readVaultView, type VaultView } from "../collector/chain.ts";
import type { ReferenceSource } from "../collector/collector.ts";
import type { MeetingJob } from "../collector/queue.ts";
import { chainVaultReader } from "../executor/vault.ts";
import type { OutsidePort } from "../outside/feed.ts";
import type { BaseCurrency } from "../replayer/pool-math.ts";
import { erc20Abi, type PoolKey, poolIdOf } from "../replayer/v4.ts";
import { type ChatRequest, type ChatResult, Council } from "./council.ts";
import { demoModel } from "./fake.ts";
import { type AgentModel, ClaudeModel } from "./model.ts";
import type {
  Actuators,
  CostModel,
  CouncilPorts,
  HandoffResult,
  HandoffTerms,
  HourlyBar,
  MeetingStore,
  PoolData,
  PoolInfo,
  PreparedMove,
  ReferencePrices,
  TrackRecord,
} from "./ports.ts";
import { chainSimulator } from "./simulate.ts";

/**
 * Gas one range move uses (remove the position, swap, add it back, through the hook), priced in USD for the move's
 * cost. Conservative: the anvil E2E checks real moves stay under it.
 */
export const MOVE_GAS = 600_000;

// ------------------------------------------------------------------------------------------------------- settings

export type CouncilModelChoice = "claude" | "scripted";

export type CouncilSettings = { state: "on"; model: CouncilModelChoice } | { state: "off"; reason: string };

/**
 * COUNCIL_MODEL: `claude` (the agents' Claude models; needs ANTHROPIC_API_KEY) or `scripted` (the fixed answers the
 * tests use: no model calls, for checking the pipeline on a chain). Unset: the council is off and woken vaults are
 * only logged.
 */
export function loadCouncilSettings(env: NodeJS.ProcessEnv = process.env): CouncilSettings {
  const raw = env.COUNCIL_MODEL?.trim().toLowerCase();
  if (!raw || raw === "off") return { state: "off", reason: "COUNCIL_MODEL is not set (claude or scripted)" };
  if (raw === "scripted") return { state: "on", model: "scripted" };
  if (raw !== "claude") return { state: "off", reason: `COUNCIL_MODEL must be claude or scripted, got "${raw}"` };
  if (!env.ANTHROPIC_API_KEY?.trim()) return { state: "off", reason: "COUNCIL_MODEL=claude needs ANTHROPIC_API_KEY" };
  return { state: "on", model: "claude" };
}

export function councilModel(choice: CouncilModelChoice): AgentModel {
  return choice === "claude" ? new ClaudeModel() : demoModel();
}

// ---------------------------------------------------------------------------------------------------------- ports

/** The pool a chain's council meets on: the replayer's pool line (`PoolSpec`) is enough. */
export interface LivePool {
  key: PoolKey;
  base: BaseCurrency;
  decimals0?: number;
  decimals1?: number;
  poolId?: Hex;
}

/** The collector's hourly bars (`CollectorService.hourly`, `ChainCollector.hourly`). */
export interface HourlyHistory {
  hourly(chain: ChainKey, poolId: Hex, hours: number, atBlock: number): HourlyBar[];
}

/** The replayer's reference price (`replayerReference`): quote per base, base being the chain's gas token. */
export type ChainReference = ReferenceSource;

interface InfoClient {
  // biome-ignore lint/suspicious/noExplicitAny: viem's readContract generics are not needed at this boundary.
  readContract(args: any): Promise<unknown>;
}

const NATIVE = "0x0000000000000000000000000000000000000000";
const NATIVE_SYMBOL: Record<ChainKey, string> = { "unichain-sepolia": "ETH", "hedera-testnet": "HBAR" };
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const poolIdFor = (pool: LivePool) => (pool.poolId ?? poolIdOf(pool.key)).toLowerCase() as Hex;

/** Decimals and symbols are read once per pool; fee and tick spacing come from the pool key. */
export function livePoolData(options: {
  clients: Partial<Record<ChainKey, InfoClient>>;
  pools: Partial<Record<ChainKey, LivePool>>;
  history: HourlyHistory;
}): PoolData {
  const cache = new Map<string, Promise<PoolInfo>>();
  const poolOf = (chain: ChainKey, poolId: Hex): LivePool => {
    const pool = options.pools[chain];
    if (!pool || poolIdFor(pool) !== poolId.toLowerCase()) throw new Error(`pool ${poolId} is not ours on ${chain}`);
    return pool;
  };
  const read = async (chain: ChainKey, pool: LivePool): Promise<PoolInfo> => {
    const client = options.clients[chain];
    if (!client) throw new Error(`no RPC client for ${chain}`);
    // A dynamic-fee flag would make key.fee meaningless as a rate; our hook pools use a fixed fee.
    if (pool.key.fee >= 0x800000) throw new Error(`the ${chain} pool has a dynamic fee`);
    const decimals = (token: Hex, known?: number) =>
      known ??
      (token === NATIVE ? 18 : client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }));
    const symbol = async (token: Hex) => {
      if (token.toLowerCase() === NATIVE) return NATIVE_SYMBOL[chain];
      try {
        return String(await client.readContract({ address: token, abi: symbolAbi, functionName: "symbol" }));
      } catch {
        return short(token);
      }
    };
    const [decimals0, decimals1, symbol0, symbol1] = await Promise.all([
      decimals(pool.key.currency0, pool.decimals0),
      decimals(pool.key.currency1, pool.decimals1),
      symbol(pool.key.currency0),
      symbol(pool.key.currency1),
    ]);
    return {
      decimals0: Number(decimals0),
      decimals1: Number(decimals1),
      symbol0,
      symbol1,
      feePips: pool.key.fee,
      tickSpacing: pool.key.tickSpacing,
      base: pool.base,
    };
  };
  return {
    info(chain, poolId) {
      const pool = poolOf(chain, poolId);
      const key = `${chain}:${poolId.toLowerCase()}`;
      let info = cache.get(key);
      if (!info) {
        info = read(chain, pool);
        cache.set(key, info);
        info.catch(() => cache.delete(key));
      }
      return info;
    },
    async hourly(chain, poolId, hours, atBlock) {
      poolOf(chain, poolId);
      return options.history.hourly(chain, poolId, hours, atBlock);
    },
  };
}

const symbolAbi = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;

/** The replayer's price for our pool on the chain. */
export function liveReference(pools: Partial<Record<ChainKey, LivePool>>, source: ChainReference): ReferencePrices {
  return {
    async read(chain, poolId) {
      const pool = pools[chain];
      if (!pool || poolIdFor(pool) !== poolId.toLowerCase()) return null;
      return source.read(chain, poolId);
    },
  };
}

/**
 * Gas for one move at the node's gas price, in USD at the reference price. The pools' base is the chain's gas token
 * (ETH on Unichain, HBAR on Hedera), so the reference (quote per base) prices it.
 */
export function liveCosts(options: {
  clients: Partial<Record<ChainKey, { getGasPrice(): Promise<bigint> }>>;
  pools: Partial<Record<ChainKey, LivePool>>;
  reference: ChainReference;
  moveGas?: number;
}): CostModel {
  const gas = options.moveGas ?? MOVE_GAS;
  return {
    async moveGasUsd(chain) {
      const client = options.clients[chain];
      if (!client) throw new Error(`no RPC client for ${chain}`);
      const pool = options.pools[chain];
      const usd = pool ? options.reference.read(chain, poolIdFor(pool))?.price : undefined;
      if (usd === undefined || !(usd > 0)) throw new Error(`no ${chain} reference price to value gas in USD`);
      const wei = await client.getGasPrice();
      return ((Number(wei) * gas) / 1e18) * usd;
    },
  };
}

/** The last meeting per vault, in memory (Kit answers chat questions from it). A restart forgets it. */
export class MemoryMeetingStore implements MeetingStore {
  readonly #latest = new Map<string, MeetingRecord>();

  async latest(chain: ChainKey, vault: Hex): Promise<MeetingRecord | null> {
    return this.#latest.get(`${chain}:${vault.toLowerCase()}`) ?? null;
  }

  async save(record: MeetingRecord): Promise<void> {
    this.#latest.set(`${record.chain}:${record.vault.toLowerCase()}`, record);
  }
}

/** The executor (T8) as the council sees it. */
export interface CouncilExecutor {
  execute(decision: CouncilDecision, move: PreparedMove, terms: HandoffTerms): Promise<HandoffResult>;
  handoffStatus(chain: ChainKey, meetingId: string): Promise<"accepted" | "expired" | "not-found">;
  requestSignature(draft: SignatureRequestDraft): Promise<{ requestId: string }>;
}

/** Kit's side effects on the real parts. */
export function liveActuators(options: {
  executor: CouncilExecutor;
  /** The public log (`HcsLog`); null when it is off, and the decision is then not logged. */
  hcs: { logDecision(record: MeetingRecord): Promise<{ ref: string }> } | null;
  /** The owner's "lower my tier" (`Scorer.lowerTier`); null when the scorer is off. */
  scorer: { lowerTier(chain: ChainKey, vault: Hex, toTier: Tier, ownerMessage?: string): Promise<void> } | null;
  reply: (chain: ChainKey, vault: Hex, text: string) => Promise<void>;
}): Actuators {
  const { executor, hcs, scorer } = options;
  return {
    execute: (decision, move, terms) => executor.execute(decision, move, terms),
    handoffStatus: (chain, meetingId) => executor.handoffStatus(chain, meetingId),
    requestSignature: (draft) => executor.requestSignature(draft),
    async logDecision(record) {
      if (!hcs) throw new Error("the HCS log is off");
      return hcs.logDecision(record);
    },
    async lowerTier(chain, vault, toTier, reason) {
      if (!scorer) throw new Error("the scorer is off, so the tier cannot be lowered from chat");
      await scorer.lowerTier(chain, vault, toTier, reason);
    },
    reply: options.reply,
  };
}

/**
 * The HCS ref Kit's `log_decision` returned in this meeting, from the meeting's own tool record. null when the log
 * failed or is off.
 */
export function decisionRef(meeting: MeetingRecord): string | null {
  const call = meeting.toolCalls.findLast((c) => c.tool === "log_decision" && c.ok);
  const output = call?.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return null;
  const ref = (output as Record<string, unknown>).ref;
  return typeof ref === "string" ? ref : null;
}

// ------------------------------------------------------------------------------------------------- the meeting

export interface MeetingRunnerOptions {
  council: Pick<Council, "meet">;
  /** For the vault's preset (`tierCeiling`) and range width. */
  clients: Partial<Record<ChainKey, InfoClient & { getBlockNumber(): Promise<bigint> }>>;
  /** Null when the scorer is off: decisions are then not scored. */
  scorer: { observe(meeting: MeetingRecord, hcsRef: string | null): Promise<unknown> } | null;
  /** The owner's goal for the vault (DES-932 `GoalBook.current`); none when absent. */
  goal?: GoalOf;
  log?: (line: string) => void;
}

/** A vault's goal now, or null. */
export type GoalOf = (chain: ChainKey, vault: Hex) => GoalRecord | null;

type DecisionTaker = MeetingRunnerOptions["scorer"];

/**
 * Logs a meeting's outcome and hands the decision, with the HCS ref Kit got, to the scorer. A failed observe is logged,
 * not thrown: the move was already handed to the executor.
 */
async function handOver(
  meeting: MeetingRecord,
  label: string,
  scorer: DecisionTaker,
  log: (line: string) => void,
): Promise<void> {
  const ref = decisionRef(meeting);
  const d = meeting.decision;
  log(
    `[meeting] ${label}: ${meeting.id} ${d.action}${d.action === "move" ? ` ${d.candidate} -> ${d.route}` : ""}, ` +
      `${meeting.outcome}, HCS ${ref ?? "not logged"}`,
  );
  if (!scorer) return;
  try {
    await scorer.observe(meeting, ref);
  } catch (error) {
    log(`[meeting] ${meeting.id}: the scorer could not take it: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Runs one queued vault's meeting (`CollectorService` `runMeeting`) and hands the decision, with the HCS ref Kit got,
 * to the scorer. The preset is the vault's tier ceiling and every move keeps the owner's range width, as the wake
 * check reads them. A vault on a chain without a client (the executor does not send there) does not meet. A meeting
 * that fails rejects (the queue logs it).
 */
export function meetingRunner(
  options: MeetingRunnerOptions,
): (job: MeetingJob, snapshot: PoolSnapshot | null) => Promise<MeetingRecord | null> {
  const log = options.log ?? ((line: string) => console.log(line));
  return async (job, snapshot) => {
    const label = `${job.chain} ${job.vault} (${job.reasons.join(", ")})`;
    if (!snapshot) {
      log(`[meeting] ${label}: no pool snapshot yet, not met`);
      return null;
    }
    const client = options.clients[job.chain];
    if (!client) {
      log(`[meeting] ${label}: the council is not on for ${job.chain}, not met`);
      return null;
    }
    const view = await readVaultView(client, job.vault);
    if (councilPaused(view)) {
      log(`[meeting] ${label}: council paused (no agent on the vault), not met`);
      return null;
    }
    if (!view.hasRange) {
      log(`[meeting] ${label}: no position yet, not met`);
      return null;
    }
    const wake: WakeReason = job.reasons[0] ?? "routine";
    const meeting = await options.council.meet({
      snapshot,
      vault: job.vault,
      wake,
      ...(job.wakeOn !== undefined ? { wakeOn: job.wakeOn } : {}),
      ...(job.signals?.length ? { signals: job.signals } : {}),
      preset: isTier(view.tierCeiling) ? view.tierCeiling : 0,
      widthTicks: view.tickUpper - view.tickLower,
      goal: options.goal?.(job.chain, job.vault) ?? null,
    });
    await handOver(meeting, label, options.scorer, log);
    return meeting;
  };
}

/**
 * The owner's chat (`Council.handleMessage`). A meeting the chat opens ("move now") goes to the scorer like a woken
 * vault's, so chat-made moves are scored too.
 */
export function chatHandler(options: {
  council: Pick<Council, "handleMessage">;
  scorer: DecisionTaker;
  goal?: GoalOf;
  log?: (line: string) => void;
}): (request: ChatRequest) => Promise<ChatResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  return async (asked) => {
    // A meeting the chat opens judges by the owner's goal too.
    const goal = options.goal?.(asked.chain, asked.vault) ?? null;
    const request = asked.context ? { ...asked, context: { ...asked.context, goal } } : asked;
    const result = await options.council.handleMessage(request);
    if (result.kind === "action") {
      await handOver(result.meeting, `${request.chain} ${request.vault} (user-request)`, options.scorer, log);
    }
    return result;
  };
}

// ------------------------------------------------------------------------------------------------------ assembly

export interface LiveCouncilOptions {
  model: AgentModel;
  /** The chains the executor sends on (its `ExecutorChain` links); the council reads and simulates there. */
  chains: Partial<Record<ChainKey, { chain: Chain; transport: Transport }>>;
  pools: Partial<Record<ChainKey, LivePool>>;
  history: HourlyHistory;
  reference: ChainReference;
  executor: CouncilExecutor & { encodeMove: Parameters<typeof chainSimulator>[0]["encodeMove"] };
  hcs: { logDecision(record: MeetingRecord): Promise<{ ref: string }> } | null;
  /** Market signals outside the pool (DES-933), for the chains that have them. */
  outside?: OutsidePort | null;
  /** The scorer (T10): takes each decision, lowers the tier on the owner's request, and is the vault's track record. */
  scorer:
    | (NonNullable<MeetingRunnerOptions["scorer"]> &
        NonNullable<Parameters<typeof liveActuators>[0]["scorer"]> &
        TrackRecord)
    | null;
  now?: () => number;
  moveGas?: number;
  /** The owners' goals (DES-932); meetings without it judge as before goals. */
  goal?: GoalOf;
  log?: (line: string) => void;
}

export interface LiveCouncil {
  council: Council;
  /** The council's reads (pools, vaults), shared with the goals' measure (DES-932). */
  ports: CouncilPorts;
  meetings: MemoryMeetingStore;
  /** For `CollectorService` `runMeeting`. Waits for the vault's turn (`exclusive`), then reads the pool's snapshot. */
  run: (job: MeetingJob, latest: () => PoolSnapshot | null) => Promise<MeetingRecord | null>;
  /**
   * The owner's chat: use this, not `council.handleMessage`, so a meeting the chat opens is scored. It does not take
   * the vault's turn itself: a caller that may open a meeting runs it inside `exclusive` (the chat route does).
   */
  chat: (request: ChatRequest) => Promise<ChatResult>;
  /** One meeting per vault at a time (`oneMeetingPerVault`), shared by `run` and the chat route. */
  exclusive: VaultTurn;
  /** The vault as the wake check reads it, on a chain the council is on. */
  vault: (chain: ChainKey, vault: Hex) => Promise<VaultView>;
  chains: ChainKey[];
  /**
   * The pool side of the chain's gas token (HBAR, ETH), the token a goal "stacks"; the other side is the dollar token it
   * "keeps". The pool's own order: on Hedera USDC sorts first, so HBAR is token1. Null for a chain without a pool.
   */
  stackToken: (chain: ChainKey) => "token0" | "token1" | null;
}

export type VaultTurn = <T>(chain: ChainKey, vault: Hex, run: () => Promise<T>) => Promise<T>;

/**
 * One meeting per vault at a time: a woken vault's meeting and one the owner's chat opens ("move now") wait for each
 * other, so two meetings never pick a move for the same vault from the same state. Calls for one vault run in order;
 * a failed one does not stop the next. Not reentrant: a call must not wait for its own vault's turn inside `run`.
 */
export function oneMeetingPerVault(): VaultTurn {
  const tails = new Map<string, Promise<void>>();
  return <T>(chain: ChainKey, vault: Hex, run: () => Promise<T>): Promise<T> => {
    const key = `${chain}:${vault.toLowerCase()}`;
    const result = (tails.get(key) ?? Promise.resolve()).then(run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

/**
 * A woken vault's meeting in its turn: the pool's snapshot is read once the turn comes, so a meeting that waited for
 * one the chat opened ("move now", minutes with Claude) meets on the pool as it is then, not as it was when woken.
 */
export function inVaultTurn(
  exclusive: VaultTurn,
  runner: (job: MeetingJob, snapshot: PoolSnapshot | null) => Promise<MeetingRecord | null>,
): LiveCouncil["run"] {
  return (job, latest) => exclusive(job.chain, job.vault, () => runner(job, latest()));
}

export function liveCouncil(options: LiveCouncilOptions): LiveCouncil {
  const log = options.log ?? ((line: string) => console.log(line));
  const clients: Partial<Record<ChainKey, PublicClient>> = {};
  for (const [key, link] of Object.entries(options.chains) as [ChainKey, { chain: Chain; transport: Transport }][]) {
    clients[key] = createPublicClient({ chain: link.chain, transport: link.transport }) as PublicClient;
  }
  const meetings = new MemoryMeetingStore();
  const ports: CouncilPorts = {
    outside: options.outside ?? null,
    pools: livePoolData({ clients, pools: options.pools, history: options.history }),
    vaults: chainVaultReader(clients),
    reference: liveReference(options.pools, options.reference),
    simulator: chainSimulator({ clients, encodeMove: (intent) => options.executor.encodeMove(intent) }),
    quoter: null,
    costs: liveCosts({
      clients,
      pools: options.pools,
      reference: options.reference,
      ...(options.moveGas ? { moveGas: options.moveGas } : {}),
    }),
    record: options.scorer ?? { recent: async () => [] },
    act: liveActuators({
      executor: options.executor,
      hcs: options.hcs,
      scorer: options.scorer,
      // The chat route answers with the reply from the meeting or message's own record; here it is only logged.
      reply: async (chain, vault, text) => log(`[council:chat] ${chain} ${vault}: ${text}`),
    }),
    meetings,
  };
  const council = new Council({ ports, model: options.model, ...(options.now ? { now: options.now } : {}) });
  const exclusive = oneMeetingPerVault();
  const goal = options.goal ? { goal: options.goal } : {};
  const runner = meetingRunner({ council, clients, scorer: options.scorer, log, ...goal });
  const run = inVaultTurn(exclusive, runner);
  const chat = chatHandler({ council, scorer: options.scorer, log, ...goal });
  const vault: LiveCouncil["vault"] = (chain, address) => {
    const client = clients[chain];
    if (!client) return Promise.reject(new Error(`the council is not on for ${chain}`));
    return readVaultView(client, address);
  };
  const stackToken: LiveCouncil["stackToken"] = (chain) => {
    const base = options.pools[chain]?.base;
    return base === "currency0" ? "token0" : base === "currency1" ? "token1" : null;
  };
  return {
    council,
    ports,
    meetings,
    run,
    chat,
    exclusive,
    vault,
    chains: Object.keys(clients) as ChainKey[],
    stackToken,
  };
}
