/**
 * ERC-8004 reputation (DES-831): one scoring result becomes one `giveFeedback` on the agent's identity, sent by the
 * scorer wallet. The identity's owner is the user's agent wallet (executor/identity.ts), and the registry refuses
 * feedback from an identity's owner or its operators ("Self-feedback not allowed"), so the scorer is another wallet.
 *
 * One feedback entry:
 * - tag1: the agent the score is for (Lumen, Nyx or Kit); the registry indexes it, so others can filter by agent.
 * - tag2: the vault address, so one agent wallet's scores split by vault.
 * - value / valueDecimals: the score as a fixed-point number (value / 10^valueDecimals).
 * - feedbackURI: the HCS record the score is about, as its Mirror Node message URL (readable without our server).
 * - feedbackHash: the hash of the snapshot that decision was made from (`PoolSnapshot.hash`, also in the HCS record).
 * - endpoint: empty (the agent has no public endpoint).
 *
 * What the score is and when one is given is the scorer's (DES-828); this module only writes it.
 */
import { AGENT_NAMES, type AgentName, CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import {
  type Chain,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  isAddress,
  isHex,
  keccak256,
  type LocalAccount,
  type PublicClient,
  parseEventLogs,
  TransactionNotFoundError,
  type TransactionReceipt,
  type Transport,
} from "viem";
import { txUrl } from "../executor/executor.ts";
import { inSenderLane } from "../sender-lane.ts";
import { NEW_FEEDBACK_EVENT, REPUTATION_ABI, type Registries } from "./registries.ts";

/** tag1 for each agent, as it appears on chain. */
export const AGENT_TAGS: Record<AgentName, string> = { lumen: "Lumen", nyx: "Nyx", kit: "Kit" };

export const DEFAULT_MIRROR_NODE_URL = "https://testnet.mirrornode.hedera.com";

/** Where a logged decision sits on HCS (DES-820): its topic and the sequence number of its first chunk. */
export interface HcsRecordRef {
  topicId: string;
  sequenceNumber: number;
}

/** One scoring result, as the scorer (DES-828) hands it over. */
export interface ScoreFeedback {
  /** The chain of the agent's identity (the vault's chain). */
  chain: ChainKey;
  /** The agent wallet's ERC-8004 agent id on that chain (decimal; ids start at 0). */
  agentId: string;
  agent: AgentName;
  vault: Hex;
  /** The score as a fixed-point number: `value / 10^decimals`. Integer (decimal string or bigint). */
  value: string | bigint;
  decimals: number;
  record: HcsRecordRef;
  /** `PoolSnapshot.hash` of the snapshot the scored decision was made from. */
  snapshotHash: Hex;
}

export interface FeedbackReceipt {
  chain: ChainKey;
  agentId: string;
  agent: AgentName;
  vault: Hex;
  /** The scorer wallet (the feedback's `clientAddress`). */
  scorer: Hex;
  reputationRegistry: Hex;
  /** Index of this entry among the scorer's entries for the agent (starts at 1): `readFeedback(agentId, scorer, i)`. */
  feedbackIndex: string;
  feedbackUri: string;
  feedbackHash: Hex;
  txHash: Hex;
  /** Explorer link to the feedback transaction: the scorecard's link to this entry. */
  link: string;
}

/** int128 bound the reference registry enforces (`MAX_ABS_VALUE = 1e38`). */
const MAX_ABS_VALUE = 10n ** 38n;
const TOPIC_ID = /^\d+\.\d+\.\d+$/;

/** The Mirror Node URL of an HCS message: what a score's feedbackURI points at. */
export function hcsMessageUri(record: HcsRecordRef, mirrorNodeUrl = DEFAULT_MIRROR_NODE_URL): string {
  if (!TOPIC_ID.test(record.topicId)) throw new Error(`${record.topicId} is not an HCS topic id`);
  if (!Number.isSafeInteger(record.sequenceNumber) || record.sequenceNumber < 1) {
    throw new Error(`${record.sequenceNumber} is not an HCS sequence number`);
  }
  return `${mirrorNodeUrl.replace(/\/+$/, "")}/api/v1/topics/${record.topicId}/messages/${record.sequenceNumber}`;
}

/** The `giveFeedback` arguments for a score, checked against what the registry accepts. Throws on a bad field. */
export function feedbackArgs(
  score: ScoreFeedback,
  mirrorNodeUrl = DEFAULT_MIRROR_NODE_URL,
): readonly [bigint, bigint, number, string, string, string, string, Hex] {
  if (!/^\d+$/.test(score.agentId)) throw new Error(`agent id ${score.agentId} is not a whole number`);
  if (!(AGENT_NAMES as readonly string[]).includes(score.agent)) throw new Error(`${score.agent} is not an agent`);
  if (!isAddress(score.vault, { strict: false })) throw new Error(`${score.vault} is not a vault address`);
  const value = typeof score.value === "bigint" ? score.value : parseInteger(score.value);
  if (value > MAX_ABS_VALUE || value < -MAX_ABS_VALUE) throw new Error(`score ${value} is out of the registry's range`);
  if (!Number.isInteger(score.decimals) || score.decimals < 0 || score.decimals > 18) {
    throw new Error(`score decimals ${score.decimals} must be 0..18`);
  }
  if (!isHex(score.snapshotHash) || score.snapshotHash.length !== 66) {
    throw new Error(`${score.snapshotHash} is not a 32-byte snapshot hash`);
  }
  return [
    BigInt(score.agentId),
    value,
    score.decimals,
    AGENT_TAGS[score.agent],
    getAddress(score.vault),
    "",
    hcsMessageUri(score.record, mirrorNodeUrl),
    score.snapshotHash.toLowerCase() as Hex,
  ] as const;
}

function parseInteger(raw: string): bigint {
  if (!/^-?\d+$/.test(raw.trim())) throw new Error(`score ${raw} is not an integer`);
  return BigInt(raw.trim());
}

/** A chain the writer can score on: its RPC and registries. */
export interface ReputationChain {
  chain: Chain;
  transport: Transport;
  registries: Registries;
}

export interface ReputationWriterOptions {
  /** The scorer wallet. Must not own (or operate) any identity it scores. */
  scorer: LocalAccount;
  chains: Partial<Record<ChainKey, ReputationChain>>;
  mirrorNodeUrl?: string;
  /** How long to wait for a receipt. Default 120 s. */
  receiptTimeoutMs?: number;
  /** Gas limit = estimate * (1 + headroom). Hedera bills at least 80% of the limit, so keep it small. Default 0.2. */
  gasHeadroom?: number;
  log?: (line: string) => void;
}

/**
 * Writes scores as ERC-8004 feedback. Sends from one chain one at a time (one nonce sequence per chain), and gives a
 * score already written in this process back instead of writing it twice.
 */
export class ReputationWriter {
  readonly scorer: Hex;
  readonly #account: LocalAccount;
  readonly #chains: Partial<Record<ChainKey, ReputationChain>>;
  readonly #clients = new Map<ChainKey, PublicClient>();
  readonly #mirror: string;
  readonly #timeout: number;
  readonly #headroom: number;
  readonly #log: (line: string) => void;
  readonly #queues = new Map<ChainKey, Promise<unknown>>();
  readonly #written = new Map<string, Promise<FeedbackReceipt>>();
  /** Transactions sent per score, kept until the score is on chain or the transaction reverted. */
  readonly #sent = new Map<string, Hex>();

  constructor(options: ReputationWriterOptions) {
    this.#account = options.scorer;
    this.scorer = options.scorer.address;
    this.#chains = options.chains;
    this.#mirror = options.mirrorNodeUrl ?? DEFAULT_MIRROR_NODE_URL;
    this.#timeout = options.receiptTimeoutMs ?? 120_000;
    this.#headroom = options.gasHeadroom ?? 0.2;
    this.#log = options.log ?? ((line) => console.log(`[reputation] ${line}`));
  }

  chains(): ChainKey[] {
    return Object.keys(this.#chains) as ChainKey[];
  }

  /** Each chain's ReputationRegistry this writer writes to. */
  registries(): Partial<Record<ChainKey, Hex>> {
    return Object.fromEntries(Object.entries(this.#chains).map(([chain, link]) => [chain, link.registries.reputation]));
  }

  client(chain: ChainKey): PublicClient {
    const link = this.#chains[chain];
    if (!link) throw new Error(`reputation is off on ${chain}`);
    let client = this.#clients.get(chain);
    if (!client) {
      client = createPublicClient({ chain: link.chain, transport: link.transport }) as PublicClient;
      this.#clients.set(chain, client);
    }
    return client;
  }

  /**
   * Writes one score. Resolves once the feedback is on chain, with the entry and its explorer link. A score already
   * written (or being written) in this process is given back, not written again; a score whose transaction was sent but
   * not seen landing waits for that transaction on a retry instead of sending a second one.
   */
  async give(score: ScoreFeedback): Promise<FeedbackReceipt> {
    const args = feedbackArgs(score, this.#mirror);
    const key = [score.chain, ...args.map(String)].join("|");
    const known = this.#written.get(key);
    if (known) return known;
    const written = this.#onChain(score.chain, () => this.#give(score, args, key));
    this.#written.set(key, written);
    // A failed write may be retried (it reuses a sent transaction, see #give).
    written.catch(() => this.#written.delete(key));
    return written;
  }

  #onChain<T>(chain: ChainKey, run: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(chain) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.#queues.set(
      chain,
      next.catch(() => undefined),
    );
    return next;
  }

  /** Whether the node knows a sent transaction; throws on any error other than "not found". */
  async #known(client: PublicClient, hash: Hex): Promise<boolean> {
    try {
      await client.getTransaction({ hash });
      return true;
    } catch (error) {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    }
  }

  async #give(score: ScoreFeedback, args: ReturnType<typeof feedbackArgs>, key: string): Promise<FeedbackReceipt> {
    const link = this.#chains[score.chain];
    if (!link) throw new Error(`reputation is off on ${score.chain}`);
    const client = this.client(score.chain);
    const registry = link.registries.reputation;
    let txHash = this.#sent.get(key);
    // Sent before but never seen landing: wait for that one while the node knows it, else send again. Only the node
    // saying it does not know the transaction counts; any other error (rate limit, gateway, timeout) keeps it and
    // rejects, so a flaky RPC never leads to a second feedback.
    if (txHash && !(await this.#known(client, txHash))) {
      this.#sent.delete(key);
      txHash = undefined;
    }
    let receipt: TransactionReceipt;
    if (!txHash) {
      // Simulating first turns a refusal (self-feedback, an unknown agent id) into an error before any gas is spent.
      await client.simulateContract({
        account: this.#account,
        address: registry,
        abi: REPUTATION_ABI,
        functionName: "giveFeedback",
        args,
      });
      const data = encodeFunctionData({ abi: REPUTATION_ABI, functionName: "giveFeedback", args });
      const estimate = await client.estimateGas({ account: this.#account.address, to: registry, data });
      const gas = (estimate * BigInt(Math.round((1 + this.#headroom) * 1000))) / 1000n;
      const wallet = createWalletClient({ account: this.#account, chain: link.chain, transport: link.transport });
      // The replayer may send from this key too: one transaction at a time, from its nonce to its receipt.
      ({ txHash, receipt } = await inSenderLane(link.chain.id, this.#account.address, async () => {
        const prepared = await wallet.prepareTransactionRequest({
          account: this.#account,
          chain: link.chain,
          to: registry,
          data,
          gas,
        });
        // biome-ignore lint/suspicious/noExplicitAny: the prepared request is exactly what signTransaction takes.
        const serialized = await wallet.signTransaction(prepared as any);
        const hash = keccak256(serialized);
        // Kept before sending: if the RPC errors after taking it, a retry finds it instead of sending a second one.
        this.#sent.set(key, hash);
        await client.sendRawTransaction({ serializedTransaction: serialized });
        this.#log(`${AGENT_TAGS[score.agent]} on agent ${score.agentId} (${score.chain}): ${txUrl(score.chain, hash)}`);
        return { txHash: hash, receipt: await client.waitForTransactionReceipt({ hash, timeout: this.#timeout }) };
      }));
    } else {
      receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: this.#timeout });
    }
    if (receipt.status !== "success") {
      this.#sent.delete(key);
      throw new Error(`the feedback ${txUrl(score.chain, txHash)} reverted`);
    }
    this.#sent.delete(key); // on chain; #written answers any later ask
    const [event] = parseEventLogs({
      abi: [NEW_FEEDBACK_EVENT],
      logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(registry)),
      eventName: "NewFeedback",
    });
    if (!event) throw new Error(`the feedback ${txUrl(score.chain, txHash)} emitted no NewFeedback event`);
    return {
      chain: score.chain,
      agentId: args[0].toString(),
      agent: score.agent,
      vault: args[4] as Hex,
      scorer: this.scorer,
      reputationRegistry: registry,
      feedbackIndex: event.args.feedbackIndex.toString(),
      feedbackUri: args[6],
      feedbackHash: args[7],
      txHash,
      link: txUrl(score.chain, txHash),
    };
  }
}

/** Explorer page of a registry contract (where its feedback events are listed). */
export function registryUrl(chain: ChainKey, registry: Hex): string {
  const base = CHAINS[chain].explorerUrl;
  return chain === "hedera-testnet" ? `${base}/contract/${registry}` : `${base}/address/${registry}`;
}
