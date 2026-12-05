/**
 * The executor (DES-826): the only part of the server that holds agent keys and sends transactions for vaults.
 *
 * - In-limit move (council route "execute"): Kit hands over the prepared `rebalance` bytes Nyx simulated. The executor
 *   reads the vault again, checks that the vault's agent is this owner's agent wallet, runs the limit check itself
 *   (exact integer port of FamiliarLimits) and asks the vault (`previewRebalance`) at the same block, simulates the
 *   bytes, checks the wallet can pay the gas, and sends them from the owner's agent wallet. Any doubt refuses, and a
 *   refusal is definite: nothing was sent. A move over the limits is never sent; the council takes it to the owner.
 * - Over-limit move (route "signature"): builds the exact `MoveRequest` the owner approves and its EIP-712 typed data
 *   with the vault's current nonce and a deadline. With the owner's signature the agent wallet sends
 *   `rebalanceWithSignature`.
 * - The signature card (DES-829): the owner may instead reject the request, or take "Shrink to fit": the largest move in
 *   the same direction the agent may make alone, checked and sent like an in-limit move. (A tier raise is the owner's
 *   own `setTier`, which the scorer builds and checks: DES-828's /scorer/raise and /scorer/owner-tier.)
 * - ERC-8004: registers the agent wallet as the agent's identity (gas from the agent wallet).
 *
 * It acts only for vaults the chain's FamiliarVaultFactory created (`isVault`), and only through the agent wallet of the
 * vault's owner as that factory-made vault reports it. Any contract can claim an owner and an agent, so without that
 * check a contract posing as a vault could make another owner's agent wallet spend its gas.
 *
 * Each meeting id is handed over at most once: the same meeting gets the first answer again, never a second send. One
 * move per vault is on its way at a time: until it lands, another move for that vault (a second answer to the same
 * signature request, an approval of another request, an agent move) is refused rather than sent to revert.
 * Records live in memory; a restart forgets them, and the vault's nonce, cooldown and the owner's deadline keep a
 * forgotten hand-off or approval from being replayed into a second move.
 */
import { randomUUID } from "node:crypto";
import {
  CHAINS,
  type ChainKey,
  type CouncilDecision,
  type DecodedRevert,
  type Hex,
  type RevertedMove,
  type SignatureRequestDraft,
  type TickRange,
  type Tier,
} from "@familiar/shared";
import {
  BaseError,
  type Chain,
  ContractFunctionZeroDataError,
  createPublicClient,
  createWalletClient,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  parseEventLogs,
  RpcError,
  RpcRequestError,
  recoverTypedDataAddress,
  TransactionNotFoundError,
  type TransactionReceipt,
  type Transport,
  UnknownRpcError,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import type { LocalAccount } from "viem/accounts";
import type { HandoffResult, HandoffTerms, MoveIntent, PreparedMove } from "../agents/ports.ts";
import { decodeRevert, revertDataFromError } from "../agents/revert.ts";
import type { MoveCall } from "../agents/simulate.ts";
import { preparedMismatch } from "../agents/tools.ts";
import {
  AGENT_WINDOW,
  buildMoveRequest,
  decodeRebalance,
  encodeRebalance,
  judgeMove,
  type LimitJudgement,
  type MoveRequest,
  protectionMismatch,
  SIGNATURE_WINDOW,
  type WindowRule,
} from "./encode.ts";
import { type AgentIdentity, agentRegistrationUri, IDENTITY_ABI, REGISTERED_EVENT } from "./identity.ts";
import {
  fitMove,
  type MoveView,
  moveView,
  type PoolToken,
  type PoolTokens,
  poolPrice,
  quoteOf,
  swapInto,
} from "./plan.ts";
import {
  REFERENCE_LIMITS,
  type ReferenceLimits,
  type ReferenceReader,
  referenceNotAfter,
  referenceRefusal,
} from "./reference.ts";
import { rebalanceDigest, typedDataJson } from "./signature.ts";
import { FACTORY_ABI, readVault, VAULT_ABI, type VaultSnapshot } from "./vault.ts";
import type { AgentWallet, AgentWallets } from "./wallets.ts";

export interface ExecutorChain {
  chain: Chain;
  transport: Transport;
  /** The FamiliarVaultFactory whose vaults this executor serves on this chain. */
  factory: Hex;
  /** ERC-8004 Identity registry on this chain, or null when there is none yet. */
  identityRegistry: Hex | null;
}

export interface ExecutorOptions {
  wallets: AgentWallets;
  chains: Partial<Record<ChainKey, ExecutorChain>>;
  now?: () => number;
  /** Seconds the owner has to sign an over-limit move (default 15 minutes). */
  signatureTtlSec?: number;
  agentWindow?: WindowRule;
  signatureWindow?: WindowRule;
  /**
   * When the RPC answers a send with an error, how long to wait (ms) before each further lookup of the transaction
   * before counting it as not sent. A relay that submits and then errs (or an RPC behind a load balancer) may only show
   * the transaction seconds later. Default [1000, 2000, 4000, 8000].
   */
  sendLookupDelaysMs?: number[];
  /** How long one wait for a sent transaction's receipt lasts (default 5 minutes). */
  receiptTimeoutMs?: number;
  /**
   * The reference price the council checks pools against (the replayer's). A shrunk move ("Shrink to fit") goes out as
   * the agent's own, so it gets the agent's reference checks first; without a reference no shrunk move is shown or sent.
   */
  reference?: ReferenceReader;
  /**
   * The limits of those checks (default the council's: 2% from the reference, and the shared rule's age limit for the
   * source, Chainlink 90 000 s; the Unichain replay price never ages).
   */
  referenceLimits?: ReferenceLimits;
  /** Pause before waiting again after an RPC error in that wait (default 5 s). */
  receiptRetryMs?: number;
  log?: (line: string) => void;
}

export type ExecutionStatus = "checking" | "sent" | "confirmed" | "reverted" | "refused";

/** A sent move as a reverted-move report names it (`RevertedMove`): whose it was, how it went, and where to. */
type Tried = Pick<RevertedMove, "meetingId" | "via" | "to">;

/** One hand-off and what became of it. */
export interface ExecutionRecord {
  meetingId: string;
  chain: ChainKey;
  vault: Hex;
  agent: Hex;
  to: TickRange;
  swap: { zeroForOne: boolean; amountIn: string; minAmountOut: string } | null;
  status: ExecutionStatus;
  refusal: "expired" | "limit" | "other" | null;
  detail: string | null;
  /** The executor's own limit check and the vault's preview, at the block they were read. */
  check: {
    blockNumber: string;
    tier: number;
    limitBps: number;
    shareBps: string;
    swapValue: string;
    vaultValue: string;
    violation: Hex;
    previewViolation: Hex;
  } | null;
  txHash: Hex | null;
  explorerUrl: string | null;
  receivedAt: string;
  sentAt: string | null;
  settledAt: string | null;
}

export type SignatureStatus = "pending" | "sent" | "confirmed" | "reverted" | "expired" | "superseded" | "rejected";

/** A move the agent may send alone at the vault's tier ("Shrink to fit"), as read at one block. */
export interface FitPlan {
  to: TickRange;
  swap: { zeroForOne: boolean; amountIn: string; minAmountOut: string };
  view: MoveView;
  blockNumber: string;
}

/** The owner's own range ("Adjust the range"), as read at one block: what the card shows before anything is sent. */
export interface OwnerMovePlan {
  from: TickRange;
  to: TickRange;
  /** `to` is the vault's range now: nothing to move. */
  same: boolean;
  /** The move as the card prints it; `view.violation` is what the vault answers the agent sending it alone. */
  view: MoveView;
  /** The vault's answer to the agent alone, encoded ("0x" when it fits). */
  violation: Hex;
  /** The agent may send it alone now: within the tier, inside the price window, and past its reference checks. */
  alone: boolean;
  /** Why not alone: the vault's limit, the price window or the reference check; null when alone. */
  reason: string | null;
  /** "Shrink to fit": the largest move toward it the agent may send alone, when over the tier's limits. */
  fit: FitPlan | null;
  /** Why there is no shrunk move, when over the limits. */
  fitReason: string | null;
  /**
   * The vault's pool as the card turns the owner's prices (quote per base) into its ticks: whether the base token is
   * currency0, both tokens' decimals and the tick spacing. Read from the vault, so a pool whose tokens sort the other
   * way than the web's deploy record still gets its own ticks.
   */
  pool: OwnerPoolGrid;
  blockNumber: string;
}

export interface OwnerPoolGrid {
  baseIsToken0: boolean;
  baseDecimals: number;
  quoteDecimals: number;
  tickSpacing: number;
}

/** What became of the owner's range: sent by the agent alone, or a signature request for the owner. */
export type OwnerMoveResult =
  | { via: "alone"; execution: ExecutionRecord }
  | { via: "signature"; request: SignatureRequestRecord };

/** What the owner is asked to sign, and what became of it. */
export interface SignatureRequestRecord {
  id: string;
  kind: SignatureRequestDraft["kind"];
  meetingId: string | null;
  chain: ChainKey;
  /** The chain's id: the EIP-712 domain's, and the one the owner's wallet must be on. */
  chainId: number;
  vault: Hex;
  owner: Hex;
  /** The agent wallet that sends the signed move. */
  agent: Hex;
  createdAt: string;
  /** ISO time after which the request is over; for a move, the vault refuses the signature after it (block time). */
  deadline: string;
  reasons: string[];
  revert: DecodedRevert | null;
  /** The vault's tier when the request was made, and the tier a raise-tier draft asks for. */
  fromTier: Tier;
  toTier: Tier | null;
  /** The move, for kind "move": the exact request and the EIP-712 typed data for `eth_signTypedData_v4`. */
  move: {
    from: TickRange;
    to: TickRange;
    amountUsd: number | null;
    nonce: string;
    digest: Hex;
    typedData: ReturnType<typeof typedDataJson>;
    /**
     * Whether the vault refused the agent this move alone at the block the request was made (the tier's limits, or its
     * wait between moves). False: it came to the owner for another reason, such as no fresh reference.
     */
    overLimit: boolean;
    /**
     * The card's numbers for it, from the executor's limit check at the block the request was made; null when the
     * pool's tokens could not be read (the owner still sees and signs the exact move).
     */
    view: MoveView | null;
  } | null;
  /**
   * How it went: "signature" (the agent wallet sent the owner's signed move), "alone" (the owner took Shrink to fit
   * and the agent sent that smaller move within the tier, `fit`). Null while nothing was sent.
   */
  via: "signature" | "alone" | null;
  fit: FitPlan | null;
  status: SignatureStatus;
  detail: string | null;
  txHash: Hex | null;
  explorerUrl: string | null;
}

/** An owner's agent wallet on each chain: the gas it holds and its ERC-8004 identity. */
export interface AgentStatus {
  owner: Hex;
  agent: Hex;
  chains: (
    | {
        chain: ChainKey;
        /** Native balance in wei (Hedera: weibar, 18 decimals like ETH). */
        balance: string;
        balanceText: string;
        registry: Hex | null;
        /** Whether the wallet holds an identity in the registry (null without a registry). */
        registered: boolean | null;
        /** The identity's agent id (from this server's registration or the registry's log), null when not found. */
        agentId: string | null;
      }
    | { chain: ChainKey; error: string }
  )[];
}

/** A refusal: nothing was sent (as opposed to a chain or RPC failure). */
export class Refusal extends Error {
  readonly reason: "expired" | "limit" | "other";

  constructor(reason: "expired" | "limit" | "other", detail: string) {
    super(detail);
    this.reason = reason;
  }
}

export function txUrl(chain: ChainKey, hash: Hex): string {
  const base = CHAINS[chain].explorerUrl;
  return chain === "hedera-testnet" ? `${base}/transaction/${hash}` : `${base}/tx/${hash}`;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** The pool's outermost tick (Uniswap v4 `TickMath.MAX_TICK`). */
const MAX_TICK = 887272;
const sameRange = (a: TickRange, b: TickRange) => a.tickLower === b.tickLower && a.tickUpper === b.tickUpper;
/**
 * Log search when an RPC refuses the whole history (the Hedera relay and Unichain's public RPC both do): one window of
 * this many blocks, found by reading the wallet's identity count at past blocks; with an RPC that cannot read past
 * blocks, at most this many windows back from the newest.
 */
const AGENT_ID_WINDOW = 1_000n;
const AGENT_ID_WINDOWS = 50;
/** How long a registered wallet whose agent id was not found is not searched for again (GET /agents is polled). */
const AGENT_ID_MISS_MS = 60_000;
/**
 * Gas limit headroom over the estimate. Hedera charges at least 80% of the limit, so it stays small. It also covers a
 * move estimated in the second of the vault's last move and mined in a later one: writing `lastMoveAt` again costs
 * more then (DES-864).
 */
export const GAS_HEADROOM = (gas: bigint) => (gas * 12n) / 10n;
const TOKEN_ABI = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const ZERO_ADDRESS: Hex = "0x0000000000000000000000000000000000000000";

export class Executor {
  readonly #wallets: AgentWallets;
  readonly #chains: Partial<Record<ChainKey, ExecutorChain>>;
  readonly #clients = new Map<ChainKey, PublicClient>();
  readonly #chainIds = new Map<ChainKey, number>();
  readonly #now: () => number;
  readonly #ttl: bigint;
  readonly #agentWindow: WindowRule;
  readonly #signatureWindow: WindowRule;
  readonly #lookupDelays: number[];
  readonly #receiptTimeout: number;
  readonly #receiptRetry: number;
  readonly #log: (line: string) => void;
  readonly #reference: ReferenceReader | null;
  readonly #referenceLimits: ReferenceLimits;
  readonly #executions = new Map<string, { record: ExecutionRecord; done: Promise<HandoffResult> }>();
  readonly #signatures = new Map<string, SignatureRequestRecord>();
  readonly #signatureByMeeting = new Map<string, string>();
  readonly #identities = new Map<string, AgentIdentity>();
  /** Agent id lookups on their way, and when one last found nothing (`chain:wallet`). */
  readonly #agentIdLookups = new Map<string, Promise<string | null>>();
  readonly #agentIdMisses = new Map<string, number>();
  readonly #locks = new Map<string, Promise<void>>();
  /** Told of each sent move the chain reverted (`watchReverted`). */
  readonly #revertWatchers = new Set<(move: RevertedMove) => void>();
  /** The move on its way for each vault (`chain:vault`), until its receipt, or until the node no longer knows it. */
  readonly #moving = new Map<string, Hex>();
  /** A registration sent for an agent wallet (`chain:wallet`) whose receipt was not seen yet. */
  readonly #registering = new Map<string, Hex>();
  /** Each pool's tokens (`chain:poolId`), for the card's prices. */
  readonly #tokens = new Map<string, Promise<PoolTokens>>();

  constructor(options: ExecutorOptions) {
    this.#wallets = options.wallets;
    this.#chains = options.chains;
    this.#now = options.now ?? Date.now;
    this.#ttl = BigInt(options.signatureTtlSec ?? 15 * 60);
    this.#agentWindow = options.agentWindow ?? AGENT_WINDOW;
    this.#signatureWindow = options.signatureWindow ?? SIGNATURE_WINDOW;
    this.#lookupDelays = options.sendLookupDelaysMs ?? [1000, 2000, 4000, 8000];
    this.#receiptTimeout = options.receiptTimeoutMs ?? 300_000;
    this.#receiptRetry = options.receiptRetryMs ?? 5_000;
    this.#log = options.log ?? ((line) => console.log(`[executor] ${line}`));
    this.#reference = options.reference ?? null;
    this.#referenceLimits = options.referenceLimits ?? REFERENCE_LIMITS;
  }

  /**
   * Calls `listener` once for each move this executor sent that the chain reverted, after its receipt, with why (the
   * transaction run again on the state after its block), its fee and the range the vault kept. Returns a stop function.
   */
  watchReverted(listener: (move: RevertedMove) => void): () => void {
    this.#revertWatchers.add(listener);
    return () => {
      this.#revertWatchers.delete(listener);
    };
  }

  /** The chains this executor can send on. */
  chains(): ChainKey[] {
    return (Object.keys(this.#chains) as ChainKey[]).filter((k) => this.#chains[k]);
  }

  /** The agent wallet of a vault owner (same address on every chain). */
  agentOf(owner: Hex): AgentWallet {
    return this.#wallets.of(owner);
  }

  /**
   * The owner of a vault the chain's factory made, read from the chain: what an owner's session is checked against
   * (`verifyOwnerSession`). Null when the factory did not make the address or the executor does not serve the chain.
   */
  async vaultOwner(chain: ChainKey, vault: Hex): Promise<Hex | null> {
    const factory = this.#chains[chain]?.factory;
    if (!factory) return null;
    const client = this.client(chain);
    const made = await client.readContract({
      address: factory,
      abi: FACTORY_ABI,
      functionName: "isVault",
      args: [vault],
    });
    if (!made) return null;
    return (await client.readContract({ address: vault, abi: VAULT_ABI, functionName: "owner" })) as Hex;
  }

  /** The owner's agent wallet, its gas and its identity on each chain (for the vault page). */
  async agentStatus(owner: Hex): Promise<AgentStatus> {
    const agent = this.#wallets.of(owner);
    const chains = await Promise.all(
      this.chains().map(async (chain): Promise<AgentStatus["chains"][number]> => {
        try {
          const client = this.client(chain);
          const registry = this.#chains[chain]?.identityRegistry ?? null;
          const [balance, held] = await Promise.all([
            client.getBalance({ address: agent.address }),
            registry
              ? (client.readContract({
                  address: registry,
                  abi: IDENTITY_ABI,
                  functionName: "balanceOf",
                  args: [agent.address],
                }) as Promise<bigint>)
              : Promise.resolve(null),
          ]);
          return {
            chain,
            balance: balance.toString(),
            balanceText: `${formatEther(balance)} ${CHAINS[chain].nativeSymbol}`,
            registry,
            registered: held === null ? null : held > 0n,
            agentId: registry && held ? await this.#agentId(chain, registry, agent.address) : null,
          };
        } catch (error) {
          return { chain, error: errorText(error) };
        }
      }),
    );
    return { owner: agent.owner, agent: agent.address, chains };
  }

  client(chain: ChainKey): PublicClient {
    let client = this.#clients.get(chain);
    if (!client) {
      const link = this.#chains[chain];
      if (!link) throw new Refusal("other", `the executor has no RPC for ${chain}`);
      client = createPublicClient({ chain: link.chain, transport: link.transport }) as PublicClient;
      this.#clients.set(chain, client);
    }
    return client;
  }

  async #chainId(chain: ChainKey): Promise<number> {
    let id = this.#chainIds.get(chain);
    if (id === undefined) {
      id = await this.client(chain).getChainId();
      this.#chainIds.set(chain, id);
    }
    return id;
  }

  // ------------------------------------------------------------------------------------------------- the agent's move

  /**
   * The vault's `rebalance` for a council intent (the simulator's `encodeMove`): the swap's `minAmountOut` and the price
   * window come from the pool as it is now (`AGENT_WINDOW`).
   */
  async encodeMove(intent: MoveIntent): Promise<MoveCall> {
    const vault = await readVault(this.client(intent.chain), intent.chain, intent.vault);
    const m = buildMoveRequest(vault, intent.to, intent.swap, this.#agentWindow);
    return { to: intent.vault, data: encodeRebalance(m) };
  }

  /** Kit's hand-off (`Actuators.execute`). Never throws for a refusal; a refusal is an answer. */
  execute(decision: CouncilDecision, move: PreparedMove, terms: HandoffTerms): Promise<HandoffResult> {
    const key = `${decision.chain}:${decision.meetingId}`;
    const known = this.#executions.get(key);
    if (known) return known.done;
    const m = decodeRebalance(move.data);
    const record: ExecutionRecord = {
      meetingId: decision.meetingId,
      chain: decision.chain,
      vault: decision.vault,
      agent: move.intent.from,
      to: move.intent.to,
      swap: m
        ? {
            zeroForOne: m.swap.zeroForOne,
            amountIn: m.swap.amountIn.toString(),
            minAmountOut: m.swap.minAmountOut.toString(),
          }
        : null,
      status: "checking",
      refusal: null,
      detail: null,
      check: null,
      txHash: null,
      explorerUrl: null,
      receivedAt: iso(this.#now()),
      sentAt: null,
      settledAt: null,
    };
    const done = this.#execute(record, decision, move, m, terms).catch((error: unknown): HandoffResult => {
      const refusal = error instanceof Refusal ? error : new Refusal("other", errorText(error));
      record.status = "refused";
      record.refusal = refusal.reason;
      record.detail = refusal.message;
      record.settledAt = iso(this.#now());
      this.#log(`refused ${key}: ${refusal.reason}: ${refusal.message}`);
      return { status: "refused", reason: refusal.reason, detail: refusal.message };
    });
    this.#executions.set(key, { record, done });
    return done;
  }

  async #execute(
    record: ExecutionRecord,
    decision: CouncilDecision,
    move: PreparedMove,
    m: MoveRequest | null,
    terms: HandoffTerms,
  ): Promise<HandoffResult> {
    const { intent } = move;
    if (decision.action !== "move" || decision.route !== "execute" || !decision.to) {
      throw new Refusal("other", "only a move decision routed to execute is sent by the agent alone");
    }
    if (
      intent.chain !== decision.chain ||
      !isAddressEqual(intent.vault, decision.vault) ||
      !sameRange(intent.to, decision.to)
    ) {
      throw new Refusal("other", "the prepared move is for a different chain, vault or range than the decision");
    }
    const wrong = preparedMismatch(move, intent);
    if (wrong || !m) throw new Refusal("other", `the prepared move ${wrong ?? "is not a rebalance call"}`);
    this.#checkNotAfter(terms);

    const client = this.client(intent.chain);
    const vault = await readVault(client, intent.chain, intent.vault);
    const agent = await this.#agentFor(vault);
    if (!isAddressEqual(intent.from, agent.address)) {
      throw new Refusal("other", `the move would be sent from ${intent.from}, not the owner's agent wallet`);
    }
    record.agent = agent.address;

    const ours = await this.#checkAlone(client, vault, m, (check) => {
      record.check = check;
    });

    const hash = await this.#sendMove(vault, move.data, () => this.#checkNotAfter(terms));
    record.status = "sent";
    record.txHash = hash;
    record.explorerUrl = txUrl(intent.chain, hash);
    record.sentAt = iso(this.#now());
    this.#log(`sent ${intent.chain}:${decision.meetingId} ${record.explorerUrl} (share ${ours.shareBps} bps)`);
    const tried = { meetingId: decision.meetingId, via: "alone", to: intent.to } as const;
    void this.#settle(intent.chain, hash, record, vault, tried, () => {
      record.status = "refused";
      record.refusal = "other";
      record.detail = "the transaction never reached the chain, so nothing was sent";
      record.settledAt = iso(this.#now());
    });
    return { status: "accepted", txHash: hash };
  }

  /**
   * The limit check of a move the agent sends alone, twice at the same block: ours (the contract's rule in integers) and
   * the vault's own (`previewRebalance`), then the price window and the swap protection. Throws a refusal unless both
   * say it fits; `onCheck` gets the numbers either way.
   */
  async #checkAlone(
    client: PublicClient,
    vault: VaultSnapshot,
    m: MoveRequest,
    onCheck: (check: NonNullable<ExecutionRecord["check"]>) => void,
  ): Promise<LimitJudgement> {
    const ours = judgeMove(vault, m);
    const preview = await this.#preview(client, vault, m);
    onCheck({
      blockNumber: vault.blockNumber.toString(),
      tier: vault.tier,
      limitBps: vault.limit.shareBps,
      shareBps: ours.shareBps.toString(),
      swapValue: ours.swapValue.toString(),
      vaultValue: ours.vaultValue.toString(),
      violation: ours.violation,
      previewViolation: "revert" in preview ? preview.revert : preview.violation,
    });
    if ("revert" in preview) {
      throw new Refusal("other", `the vault refuses the move: ${decodeRevert(preview.revert).reason}`);
    }
    if (ours.violation !== "0x" || preview.violation !== "0x") {
      const reason = decodeRevert(preview.violation !== "0x" ? preview.violation : ours.violation).reason;
      const disagree = ours.violation !== preview.violation ? " (the executor's check and the vault's disagree)" : "";
      throw new Refusal("limit", `${reason}${disagree}`);
    }
    if (ours.swapValue !== preview.swapValue || ours.vaultValue !== preview.vaultValue) {
      throw new Refusal(
        "other",
        `the executor values the swap at ${ours.swapValue} of ${ours.vaultValue} and the vault at ${preview.swapValue} of ${preview.vaultValue}; not sent while they differ`,
      );
    }
    if (!ours.inWindow) throw new Refusal("other", "the pool price is outside the move's price window");
    const loose = protectionMismatch(vault, m, this.#agentWindow);
    if (loose) throw new Refusal("other", `the prepared move ${loose}`);
    return ours;
  }

  /** `Actuators.handoffStatus`: what became of a meeting's hand-off. */
  async handoffStatus(chain: ChainKey, meetingId: string): Promise<"accepted" | "expired" | "not-found"> {
    const known = this.#executions.get(`${chain}:${meetingId}`);
    if (!known) return "not-found";
    const result = await known.done;
    if (result.status === "accepted") return "accepted";
    return result.reason === "expired" ? "expired" : "not-found";
  }

  /** Hand-offs, newest first. */
  executions(filter: { chain?: ChainKey; vault?: Hex } = {}): ExecutionRecord[] {
    return [...this.#executions.values()]
      .map((e) => e.record)
      .filter(
        (r) => (!filter.chain || r.chain === filter.chain) && (!filter.vault || isAddressEqual(r.vault, filter.vault)),
      )
      .reverse();
  }

  #checkNotAfter(terms: HandoffTerms): void {
    if (terms.notAfter !== null && !(this.#now() <= Date.parse(terms.notAfter))) {
      throw new Refusal("expired", `the reference price expired at ${terms.notAfter}, before the move was sent`);
    }
  }

  /** The owner's agent wallet, for a vault the factory made whose agent is that wallet. */
  async #agentFor(vault: VaultSnapshot): Promise<AgentWallet> {
    await this.#genuine(vault);
    const agent = this.#wallets.of(vault.owner);
    if (!isAddressEqual(vault.agent, agent.address)) {
      throw new Refusal(
        "other",
        `the vault's agent is ${vault.agent}, not the owner's agent wallet ${agent.address}; the owner sets it with setAgent`,
      );
    }
    return agent;
  }

  /** Refuses a vault the chain's factory did not create (checked at the block the vault was read). */
  async #genuine(vault: VaultSnapshot): Promise<void> {
    const factory = this.#chains[vault.chain]?.factory;
    if (!factory) throw new Refusal("other", `the executor has no vault factory for ${vault.chain}`);
    const made = await this.client(vault.chain).readContract({
      address: factory,
      abi: FACTORY_ABI,
      functionName: "isVault",
      args: [vault.vault],
      blockNumber: vault.blockNumber,
    });
    if (!made) throw new Refusal("other", `${vault.vault} is not a vault of the Familiar factory ${factory}`);
  }

  /** `previewRebalance` at the block the vault was read. */
  async #preview(
    client: PublicClient,
    vault: VaultSnapshot,
    m: MoveRequest,
  ): Promise<{ violation: Hex; swapValue: bigint; vaultValue: bigint } | { revert: Hex }> {
    let result: { data?: Hex | undefined };
    try {
      result = await client.call({
        account: vault.agent,
        to: vault.vault,
        data: encodeFunctionData({ abi: VAULT_ABI, functionName: "previewRebalance", args: [m] }),
        blockNumber: vault.blockNumber,
      });
    } catch (error) {
      const data = revertDataFromError(error);
      if (data) return { revert: data };
      throw error;
    }
    if (!result.data) throw new Error("previewRebalance returned no data");
    const [violation, swapValue, vaultValue] = decodeFunctionResult({
      abi: VAULT_ABI,
      functionName: "previewRebalance",
      data: result.data,
    });
    return { violation, swapValue, vaultValue };
  }

  // ------------------------------------------------------------------------------------------- the owner's signature

  /** Kit's signature request (`Actuators.requestSignature`). Idempotent per meeting. */
  async requestSignature(draft: SignatureRequestDraft): Promise<{ requestId: string }> {
    const meetingKey = draft.meetingId ? `${draft.chain}:${draft.meetingId}:${draft.kind}` : null;
    if (!meetingKey) return this.#requestSignature(draft, null);
    // One at a time per meeting, so a second call while the first reads the chain gets the same request.
    return this.#serial(`request:${meetingKey}`, () => this.#requestSignature(draft, meetingKey));
  }

  async #requestSignature(draft: SignatureRequestDraft, meetingKey: string | null): Promise<{ requestId: string }> {
    const existing = meetingKey ? this.#signatureByMeeting.get(meetingKey) : undefined;
    if (existing) return { requestId: existing };

    const client = this.client(draft.chain);
    const vault = await readVault(client, draft.chain, draft.vault);
    // A move is sent by the agent wallet, so it must be the vault's agent; a tier raise the owner sends themselves.
    const agent = draft.kind === "move" ? await this.#agentFor(vault) : this.#wallets.of(vault.owner);
    if (draft.kind !== "move") await this.#genuine(vault);
    // The vault checks the deadline against block time: count the owner's time from whichever clock is later, so a
    // chain running ahead of this server's clock does not cut it short.
    const nowSec = BigInt(Math.floor(this.#now() / 1000));
    const deadline = (vault.timestamp > nowSec ? vault.timestamp : nowSec) + this.#ttl;
    const record: SignatureRequestRecord = {
      id: `sig_${randomUUID()}`,
      kind: draft.kind,
      meetingId: draft.meetingId,
      chain: draft.chain,
      chainId: await this.#chainId(draft.chain),
      vault: draft.vault,
      owner: vault.owner,
      agent: agent.address,
      createdAt: iso(this.#now()),
      deadline: iso(Number(deadline) * 1000),
      reasons: draft.reasons,
      revert: draft.revert,
      fromTier: vault.tier as Tier,
      toTier: draft.toTier,
      move: null,
      via: null,
      fit: null,
      status: "pending",
      detail: null,
      txHash: null,
      explorerUrl: null,
    };
    if (draft.kind === "move") {
      if (!draft.to) throw new Error("a move signature request needs the new range");
      const swap = draft.swap ?? { zeroForOne: false, amountIn: "0", amountUsd: 0 };
      const request = buildMoveRequest(vault, draft.to, swap, this.#signatureWindow);
      const approval = {
        chainId: await this.#chainId(draft.chain),
        vault: draft.vault,
        from: vault.range,
        request,
        nonce: vault.nonce,
        deadline,
      };
      const digest = rebalanceDigest(approval);
      const onChain = (await client.readContract({
        address: draft.vault,
        abi: VAULT_ABI,
        functionName: "rebalanceDigest",
        args: [request, vault.nonce, deadline],
        blockNumber: vault.blockNumber,
      })) as Hex;
      if (onChain !== digest) {
        throw new Error(`the vault's digest ${onChain} differs from the typed data's ${digest}; not asking the owner`);
      }
      const judged = judgeMove(vault, request);
      let view: MoveView | null = null;
      try {
        view = moveView(vault, await this.#poolTokens(client, vault), request, judged);
      } catch (error) {
        // The card's numbers are not worth the request: without them the owner still signs the exact move.
        this.#log(
          `no card numbers for ${draft.chain}:${draft.vault}: ${error instanceof Error ? error.message : error}`,
        );
      }
      record.move = {
        from: vault.range,
        to: draft.to,
        amountUsd: draft.swap?.amountUsd ?? null,
        nonce: vault.nonce.toString(),
        digest,
        typedData: typedDataJson(approval),
        overLimit: judged.violation !== "0x",
        view,
      };
    }
    this.#signatures.set(record.id, record);
    if (meetingKey) this.#signatureByMeeting.set(meetingKey, record.id);
    this.#log(`signature request ${record.id} (${draft.kind}) for ${draft.chain}:${draft.vault}`);
    return { requestId: record.id };
  }

  signatureRequest(id: string): SignatureRequestRecord | null {
    const record = this.#signatures.get(id);
    if (!record) return null;
    this.#expire(record);
    return record;
  }

  /** Signature requests, newest first. */
  signatureRequests(filter: { chain?: ChainKey; vault?: Hex } = {}): SignatureRequestRecord[] {
    return [...this.#signatures.values()]
      .filter(
        (r) => (!filter.chain || r.chain === filter.chain) && (!filter.vault || isAddressEqual(r.vault, filter.vault)),
      )
      .map((r) => {
        this.#expire(r);
        return r;
      })
      .reverse();
  }

  #expire(record: SignatureRequestRecord): void {
    if (record.status === "pending" && this.#now() > Date.parse(record.deadline)) {
      record.status = "expired";
      record.detail = `the owner did not sign before ${record.deadline}`;
    }
  }

  /**
   * The owner signed a move request: the agent wallet sends `rebalanceWithSignature` with it. Throws (nothing sent) when
   * the request is not pending, the signature is not the owner's, or the vault moved since (the approval no longer
   * holds: its nonce or range is gone).
   */
  submitSignature(id: string, signature: Hex): Promise<SignatureRequestRecord> {
    // One answer at a time per request: a second one (a double click, a retry) waits, then finds the request sent.
    return this.#serial(`signature:${id}`, () => this.#submitSignature(id, signature));
  }

  async #submitSignature(id: string, signature: Hex): Promise<SignatureRequestRecord> {
    const record = this.signatureRequest(id);
    if (!record) throw new Refusal("other", `no signature request ${id}`);
    if (record.kind !== "move" || !record.move) throw new Refusal("other", "only move requests carry a signature");
    if (record.status !== "pending") throw new Refusal("other", `the request is ${record.status}`);
    const { typedData } = record.move;
    const request = typedMessageToRequest(typedData.message);
    const deadline = BigInt(typedData.message.deadline);
    const signer = await recoverTypedDataAddress({
      domain: typedData.domain,
      types: { Rebalance: typedData.types.Rebalance },
      primaryType: "Rebalance",
      message: {
        ...typedData.message,
        amountIn: request.swap.amountIn,
        minAmountOut: request.swap.minAmountOut,
        minSqrtPriceX96: request.minSqrtPriceX96,
        maxSqrtPriceX96: request.maxSqrtPriceX96,
        nonce: BigInt(typedData.message.nonce),
        deadline,
      },
      signature,
    }).catch(() => null);
    if (!signer || !isAddressEqual(signer, record.owner)) {
      throw new Refusal("other", "the signature is not the vault owner's");
    }

    const client = this.client(record.chain);
    const vault = await readVault(client, record.chain, record.vault);
    if (vault.nonce.toString() !== record.move.nonce || !sameRange(vault.range, record.move.from)) {
      record.status = "superseded";
      record.detail = "the vault moved after the request, so this approval no longer holds";
      throw new Refusal("other", record.detail);
    }
    const agent = await this.#agentFor(vault);
    const data = encodeFunctionData({
      abi: VAULT_ABI,
      functionName: "rebalanceWithSignature",
      args: [request, deadline, signature],
    });
    const hash = await this.#sendMove(vault, data, () => {
      if (BigInt(Math.floor(this.#now() / 1000)) > deadline)
        throw new Refusal("expired", "the signature's deadline passed");
    });
    record.status = "sent";
    record.via = "signature";
    record.txHash = hash;
    record.explorerUrl = txUrl(record.chain, hash);
    this.#log(`sent signed move ${record.id} from ${agent.address}: ${record.explorerUrl}`);
    const tried = { meetingId: record.meetingId ?? record.id, via: "signature", to: record.move.to } as const;
    void this.#settle(record.chain, hash, record, vault, tried, () => {
      // Nothing landed and the approval still holds: the owner's signature can be sent again before its deadline.
      record.via = null;
      record.txHash = null;
      record.explorerUrl = null;
      this.#reopen(record, "the transaction never reached the chain; the signature can be sent again");
    });
    return record;
  }

  /** The owner rejected a pending request: nothing is sent, and the request takes no answer after this. */
  rejectSignature(id: string): Promise<SignatureRequestRecord> {
    return this.#serial(`signature:${id}`, async () => {
      const record = this.#pending(id);
      record.status = "rejected";
      record.detail = "the owner rejected it; nothing was sent";
      this.#log(`rejected ${record.id} (${record.kind}) for ${record.chain}:${record.vault}`);
      return record;
    });
  }

  /**
   * "Shrink to fit" for a pending move request: the largest move toward the requested range the agent may make alone
   * at the vault's tier now (null with the reason when there is none). Nothing is sent.
   */
  async fitPreview(id: string): Promise<{ fit: FitPlan | null; reason: string | null }> {
    const record = this.#pending(id);
    if (!record.move) throw new Refusal("other", "only a move request can shrink to fit");
    const client = this.client(record.chain);
    const vault = await readVault(client, record.chain, record.vault);
    const tokens = await this.#poolTokens(client, vault);
    this.#fitGuard(record, record.move, vault, tokens);
    const found = fitMove(vault, tokens, record.move.to, this.#agentWindow);
    if (!found.fit) return { fit: null, reason: found.reason };
    const fit = await this.#fitPlan(client, vault, found.fit.request, found.fit.judged);
    // Not serialized with the answers (a preview only reads): one that landed meanwhile stands, and no fit is shown.
    this.#stillPending(record);
    return { fit, reason: null };
  }

  /**
   * The owner took the shrunk move (`to`, as `fitPreview` showed it): the agent wallet sends it alone, after the same
   * checks as any in-limit move, and the signature request is answered with it. Throws (nothing sent) when the request
   * is not pending, or the fit at this block is another range (the price or the vault moved: the owner looks again).
   */
  sendFit(id: string, to: TickRange): Promise<SignatureRequestRecord> {
    return this.#serial(`signature:${id}`, async () => {
      const record = this.#pending(id);
      if (!record.move) throw new Refusal("other", "only a move request can shrink to fit");
      const client = this.client(record.chain);
      const vault = await readVault(client, record.chain, record.vault);
      const agent = await this.#agentFor(vault);
      const tokens = await this.#poolTokens(client, vault);
      const freshUntil = this.#fitGuard(record, record.move, vault, tokens);
      const found = fitMove(vault, tokens, record.move.to, this.#agentWindow);
      if (!found.fit) throw new Refusal("limit", `nothing smaller fits now: ${found.reason}`);
      if (!sameRange(found.fit.to, to)) {
        throw new Refusal(
          "other",
          `the move that fits is now ${found.fit.to.tickLower}..${found.fit.to.tickUpper}, not ${to.tickLower}..${to.tickUpper}; look again`,
        );
      }
      const m = found.fit.request;
      await this.#checkAlone(client, vault, m, () => {});
      const plan = await this.#fitPlan(client, vault, m, found.fit.judged);
      // The checks, the gas estimate and the send queue take time: the request's deadline and when the reference stops
      // counting (Chainlink) are checked again right before the move leaves, as for a meeting's move.
      const hash = await this.#sendMove(vault, encodeRebalance(m), () => {
        this.#stillPending(record);
        if (freshUntil !== null && !(this.#now() <= freshUntil)) {
          throw new Refusal(
            "expired",
            `the reference price expired at ${iso(freshUntil)}, before the shrunk move was sent`,
          );
        }
      });
      record.status = "sent";
      record.via = "alone";
      record.fit = plan;
      record.txHash = hash;
      record.explorerUrl = txUrl(record.chain, hash);
      record.detail = null;
      this.#log(`sent shrunk move ${record.id} from ${agent.address}: ${record.explorerUrl}`);
      const tried = { meetingId: record.meetingId ?? record.id, via: "alone", to: plan.to } as const;
      void this.#settle(record.chain, hash, record, vault, tried, () => {
        record.via = null;
        record.fit = null;
        record.txHash = null;
        record.explorerUrl = null;
        this.#reopen(record, "the shrunk move never reached the chain; nothing moved");
      });
      return record;
    });
  }

  /** A request that still takes an answer (pending and not past its deadline). */
  #pending(id: string): SignatureRequestRecord {
    const record = this.signatureRequest(id);
    if (!record) throw new Refusal("other", `no signature request ${id}`);
    this.#stillPending(record);
    return record;
  }

  /** Throws, leaving the request as it is, once it no longer takes an answer: answered, superseded or past its deadline. */
  #stillPending(record: SignatureRequestRecord): void {
    this.#expire(record);
    if (record.status !== "pending") throw new Refusal("other", `the request is ${record.status}`);
  }

  /**
   * What a shrunk move must pass before it is shown or sent, besides the tier's limits: the request still stands (the
   * vault's nonce and range are as when it was made; otherwise it is superseded), it came to the owner over the tier's
   * limits (a move within them came for another reason, such as no fresh reference, and is only signed or rejected),
   * and the pool price passes the agent's reference checks, since the agent sends the move as its own. Returns when the
   * reference stops counting (a Chainlink price), or null when it never does (the Unichain replay price).
   */
  #fitGuard(
    record: SignatureRequestRecord,
    move: NonNullable<SignatureRequestRecord["move"]>,
    vault: VaultSnapshot,
    tokens: PoolTokens,
  ): number | null {
    // The chain was read before this: an answer that landed meanwhile (signed, shrunk, rejected) is not overwritten.
    this.#stillPending(record);
    if (vault.nonce.toString() !== move.nonce || !sameRange(vault.range, move.from)) {
      record.status = "superseded";
      record.detail = "the vault moved after the request, so this approval no longer holds";
      throw new Refusal("other", record.detail);
    }
    if (!move.overLimit) {
      throw new Refusal(
        "other",
        `this move is within Tier ${record.fromTier}; it came to you for another reason (${record.reasons[0] ?? "the council's checks"}), so it can only be signed or rejected`,
      );
    }
    return this.#referenceGuard(vault, tokens);
  }

  /**
   * The agent's reference checks on the pool price, for a move the agent sends as its own outside a meeting (a shrunk
   * move, the owner's own range). Throws a refusal when they fail; returns when the reference stops counting (a
   * Chainlink price), or null when it never does (the Unichain replay price).
   */
  #referenceGuard(vault: VaultSnapshot, tokens: PoolTokens): number | null {
    const p = poolPrice(vault.pool.sqrtPriceX96, tokens);
    const inReference = tokens.quote === "token1" ? p : 1 / p;
    let quote: ReturnType<ReferenceReader["read"]> = null;
    try {
      quote = this.#reference?.read(vault.chain, vault.pool.id) ?? null;
    } catch {
      quote = null;
    }
    const refused = referenceRefusal(vault.chain, quote, inReference, this.#now(), this.#referenceLimits);
    if (refused) throw new Refusal("other", refused);
    return referenceNotAfter(quote, this.#referenceLimits);
  }

  // ------------------------------------------------------------------------------------------ the owner's own range

  /**
   * What moving the vault to a range the owner picked takes ("Adjust the range"), read at one block: the rebalancing
   * swap, the vault's answer to the agent sending it alone, and when the agent may not, the largest move toward it that
   * it may ("Shrink to fit"). `to` null plans the range the vault has now (the card's starting point). Nothing is sent.
   */
  async ownerMovePlan(chain: ChainKey, vault: Hex, to: TickRange | null): Promise<OwnerMovePlan> {
    const client = this.client(chain);
    const snapshot = await readVault(client, chain, vault);
    const { plan } = await this.#ownerPlan(client, snapshot, to ?? snapshot.range);
    return plan;
  }

  /**
   * Moves the vault to the owner's range. Within the tier (and the agent's reference checks) the agent wallet sends it
   * alone at once, with the same checks as a meeting's move; otherwise it becomes a signature request for the owner,
   * answered like a meeting's (sign, Shrink to fit, reject). One at a time per vault. The routes take the owner's
   * session first: the agent's gas is the owner's.
   */
  ownerMove(chain: ChainKey, vault: Hex, to: TickRange): Promise<OwnerMoveResult> {
    return this.#serial(`owner-move:${chain}:${vault.toLowerCase()}`, async () => {
      const client = this.client(chain);
      const snapshot = await readVault(client, chain, vault);
      const agent = await this.#agentFor(snapshot);
      const { plan, request, freshUntil } = await this.#ownerPlan(client, snapshot, to);
      if (plan.same) throw new Refusal("other", "that is the vault's range now; nothing to move");
      if (!plan.alone) {
        // The owner's earlier picks still waiting for a signature (the wallet closed unsigned, a second tab): the same
        // range gets the same request back while its approval still holds, so the owner sees one card, not two.
        const overLimit = plan.violation !== "0x";
        const same = this.#ownerPending(chain, vault).find((r) => this.#stillAsks(r, snapshot, to, overLimit));
        if (same) {
          await this.#supersedeOwnerPicks(same, snapshot, to);
          return { via: "signature", request: same };
        }
        const { requestId } = await this.#requestSignature(
          {
            kind: "move",
            meetingId: null,
            chain,
            vault,
            to,
            toTier: null,
            swap: {
              zeroForOne: request.swap.zeroForOne,
              amountIn: request.swap.amountIn.toString(),
              amountUsd: plan.view.swap,
            },
            // The card shows the vault's answer (`revert`) under it; the price window or the reference say why here.
            reasons: [
              plan.violation !== "0x"
                ? "You picked this range, and the agents may not move there alone"
                : `You picked this range, and the agents may not move there alone now: ${plan.reason ?? "it needs your signature"}`,
            ],
            revert: plan.violation !== "0x" ? decodeRevert(plan.violation) : null,
          },
          null,
        );
        const record = this.#signatures.get(requestId);
        if (!record) throw new Error(`signature request ${requestId} was not kept`);
        // Another range (or one whose approval went stale) replaces them: one pick waits at a time.
        await this.#supersedeOwnerPicks(record, snapshot, to);
        return { via: "signature", request: record };
      }
      const record: ExecutionRecord = {
        meetingId: `owner_${randomUUID()}`,
        chain,
        vault,
        agent: agent.address,
        to,
        swap: {
          zeroForOne: request.swap.zeroForOne,
          amountIn: request.swap.amountIn.toString(),
          minAmountOut: request.swap.minAmountOut.toString(),
        },
        status: "checking",
        refusal: null,
        detail: null,
        check: null,
        txHash: null,
        explorerUrl: null,
        receivedAt: iso(this.#now()),
        sentAt: null,
        settledAt: null,
      };
      await this.#checkAlone(client, snapshot, request, (check) => {
        record.check = check;
      });
      // The checks and the send queue take time: the reference is checked again right before the move leaves.
      const hash = await this.#sendMove(snapshot, encodeRebalance(request), () => {
        if (freshUntil !== null && !(this.#now() <= freshUntil)) {
          throw new Refusal("expired", `the reference price expired at ${iso(freshUntil)}, before the move was sent`);
        }
      });
      record.status = "sent";
      record.txHash = hash;
      record.explorerUrl = txUrl(chain, hash);
      record.sentAt = iso(this.#now());
      this.#executions.set(`${chain}:${record.meetingId}`, {
        record,
        done: Promise.resolve({ status: "accepted", txHash: hash }),
      });
      this.#log(`sent the owner's range ${record.meetingId} for ${chain}:${vault}: ${record.explorerUrl}`);
      // A revert is reported under this move's own id: no meeting has it, so the council screen does not draw it.
      const tried = { meetingId: record.meetingId, via: "alone", to } as const;
      void this.#settle(chain, hash, record, snapshot, tried, () => {
        record.status = "refused";
        record.refusal = "other";
        record.detail = "the transaction never reached the chain, so nothing was sent";
        record.settledAt = iso(this.#now());
      });
      return { via: "alone", execution: record };
    });
  }

  async #ownerPlan(
    client: PublicClient,
    vault: VaultSnapshot,
    to: TickRange,
  ): Promise<{ plan: OwnerMovePlan; request: MoveRequest; freshUntil: number | null }> {
    if (!vault.hasRange) throw new Refusal("other", "the vault has no position yet, so there is no range to move");
    const spacing = vault.pool.tickSpacing;
    if (
      !Number.isInteger(to.tickLower) ||
      !Number.isInteger(to.tickUpper) ||
      to.tickLower >= to.tickUpper ||
      to.tickLower % spacing !== 0 ||
      to.tickUpper % spacing !== 0 ||
      to.tickLower < -MAX_TICK ||
      to.tickUpper > MAX_TICK
    ) {
      throw new Refusal(
        "other",
        `the range ${to.tickLower}..${to.tickUpper} is not one the pool takes: lower < upper, both multiples of ${spacing}`,
      );
    }
    const tokens = await this.#poolTokens(client, vault);
    const request = buildMoveRequest(vault, to, swapInto(vault, tokens, to), this.#agentWindow);
    const judged = judgeMove(vault, request);
    const view = moveView(vault, tokens, request, judged);
    const same = sameRange(to, vault.range);
    let reason: string | null = null;
    let freshUntil: number | null = null;
    if (same) reason = "that is the vault's range now";
    else if (judged.violation !== "0x") reason = decodeRevert(judged.violation).reason;
    else if (!judged.inWindow) reason = "the pool price is outside the move's price window";
    else {
      try {
        freshUntil = this.#referenceGuard(vault, tokens);
      } catch (error) {
        reason = errorText(error);
      }
    }
    // A shrunk move goes out as the agent's own: only over the tier's limits, and only with the reference checks passed.
    let fit: FitPlan | null = null;
    let fitReason: string | null = null;
    if (!same && judged.violation !== "0x") {
      const found = fitMove(vault, tokens, to, this.#agentWindow);
      if (found.fit) {
        try {
          this.#referenceGuard(vault, tokens);
          fit = await this.#fitPlan(client, vault, found.fit.request, found.fit.judged);
        } catch (error) {
          fitReason = errorText(error);
        }
      } else fitReason = found.reason;
    }
    const plan: OwnerMovePlan = {
      from: vault.range,
      to,
      same,
      view,
      violation: judged.violation,
      alone: reason === null,
      reason,
      fit,
      fitReason,
      pool: {
        baseIsToken0: tokens.quote === "token1",
        baseDecimals: tokens.quote === "token1" ? tokens.token0.decimals : tokens.token1.decimals,
        quoteDecimals: tokens.quote === "token1" ? tokens.token1.decimals : tokens.token0.decimals,
        tickSpacing: vault.pool.tickSpacing,
      },
      blockNumber: vault.blockNumber.toString(),
    };
    return { plan, request, freshUntil };
  }

  async #fitPlan(client: PublicClient, vault: VaultSnapshot, m: MoveRequest, judged: LimitJudgement): Promise<FitPlan> {
    return {
      to: { tickLower: m.tickLower, tickUpper: m.tickUpper },
      swap: {
        zeroForOne: m.swap.zeroForOne,
        amountIn: m.swap.amountIn.toString(),
        minAmountOut: m.swap.minAmountOut.toString(),
      },
      view: moveView(vault, await this.#poolTokens(client, vault), m, judged),
      blockNumber: vault.blockNumber.toString(),
    };
  }

  /** The pool's two tokens, their symbols and decimals (a native currency is the chain's own, 18 decimals). */
  #poolTokens(client: PublicClient, vault: VaultSnapshot): Promise<PoolTokens> {
    const key = `${vault.chain}:${vault.pool.id}`;
    let known = this.#tokens.get(key);
    if (!known) {
      const token = async (address: Hex): Promise<PoolToken> => {
        if (isAddressEqual(address, ZERO_ADDRESS)) {
          return { address, symbol: CHAINS[vault.chain].nativeSymbol, decimals: 18 };
        }
        const [symbol, decimals] = await Promise.all([
          client.readContract({ address, abi: TOKEN_ABI, functionName: "symbol" }),
          client.readContract({ address, abi: TOKEN_ABI, functionName: "decimals" }),
        ]);
        return { address, symbol, decimals: Number(decimals) };
      };
      known = Promise.all([token(vault.pool.token0), token(vault.pool.token1)]).then(([token0, token1]) => ({
        token0,
        token1,
        quote: quoteOf(token0.symbol, token1.symbol),
      }));
      // A failed read is not kept: the next request reads again.
      known.catch(() => this.#tokens.delete(key));
      this.#tokens.set(key, known);
    }
    return known;
  }

  // ------------------------------------------------------------------------------------------------ ERC-8004 identity

  /**
   * Registers the owner's agent wallet in the chain's ERC-8004 Identity registry, paid from the agent wallet's gas.
   * Only for an owner with a vault from the factory on one of the executor's chains (registration comes with the vault,
   * on every chain). Idempotent: a wallet that already holds an identity is not registered again.
   */
  async registerIdentity(chain: ChainKey, owner: Hex): Promise<AgentIdentity> {
    const registry = this.#chains[chain]?.identityRegistry;
    if (!registry) throw new Error(`no ERC-8004 Identity registry is configured for ${chain}`);
    if (!(await this.#ownsVault(owner, chain))) throw new Error(`${owner} has no Familiar vault yet`);
    const agent = this.#wallets.of(owner);
    const key = `${chain}:${agent.address.toLowerCase()}`;
    return this.#serial(`identity:${key}`, async () => {
      const known = this.#identities.get(key);
      if (known) return known;
      const client = this.client(chain);
      const wait = Math.min(this.#receiptTimeout, 120_000);
      // A registration sent before whose receipt was not seen (an RPC error, a slow chain): wait for that one instead of
      // sending a second beside it while the registry does not show the first yet.
      const pending = this.#registering.get(key);
      if (pending) {
        const receipt = await this.#landing(chain, pending, wait);
        if (receipt) return this.#registered(chain, registry, agent.address, pending, receipt);
        this.#registering.delete(key);
      }
      const held = (await client.readContract({
        address: registry,
        abi: IDENTITY_ABI,
        functionName: "balanceOf",
        args: [agent.address],
      })) as bigint;
      if (held > 0n) {
        const agentId = await this.#agentId(chain, registry, agent.address);
        return this.#identities.get(key) ?? { chain, registry, address: agent.address, agentId, txHash: null };
      }
      const data = encodeFunctionData({
        abi: IDENTITY_ABI,
        functionName: "register",
        args: [agentRegistrationUri(agent.address)],
      });
      const hash = await this.#send(chain, this.#wallets.signer(owner), registry, data);
      this.#registering.set(key, hash);
      const receipt = await this.#landing(chain, hash, wait);
      if (!receipt) {
        this.#registering.delete(key);
        throw new Error(`the registration ${txUrl(chain, hash)} never reached the chain; nothing was registered`);
      }
      return this.#registered(chain, registry, agent.address, hash, receipt);
    });
  }

  /**
   * The owner's agent wallet's ERC-8004 agent id on the chain, read only: the cached identity, or a lookup of the
   * wallet's registration in the registry. Null when it holds none; throws when the registry cannot say which it holds.
   * Never registers; the scorer (DES-828) asks this before writing a score.
   */
  async identityOf(chain: ChainKey, owner: Hex): Promise<string | null> {
    const registry = this.#chains[chain]?.identityRegistry;
    if (!registry) return null;
    const agent = this.#wallets.of(owner);
    const key = `${chain}:${agent.address.toLowerCase()}`;
    const known = this.#identities.get(key);
    if (known) return known.agentId;
    const held = (await this.client(chain).readContract({
      address: registry,
      abi: IDENTITY_ABI,
      functionName: "balanceOf",
      args: [agent.address],
    })) as bigint;
    if (held === 0n) return null;
    const agentId = await this.#agentId(chain, registry, agent.address);
    if (agentId === null)
      throw new Error("the agent wallet holds an ERC-8004 identity whose id the RPC's logs do not show");
    return agentId;
  }

  /**
   * The agent id of a wallet that holds an identity: cached, or looked up in the registry's log once at a time and
   * cached when found. A lookup that found nothing is not repeated for a minute.
   */
  async #agentId(chain: ChainKey, registry: Hex, agent: Hex): Promise<string | null> {
    const key = `${chain}:${agent.toLowerCase()}`;
    const known = this.#identities.get(key);
    if (known) return known.agentId;
    const missed = this.#agentIdMisses.get(key);
    if (missed !== undefined && Date.now() - missed < AGENT_ID_MISS_MS) return null;
    let lookup = this.#agentIdLookups.get(key);
    if (!lookup) {
      lookup = this.#findAgentId(this.client(chain), registry, agent)
        .then((agentId) => {
          if (agentId === null) this.#agentIdMisses.set(key, Date.now());
          else if (!this.#identities.has(key)) {
            this.#identities.set(key, { chain, registry, address: agent, agentId, txHash: null });
          }
          return agentId;
        })
        .finally(() => this.#agentIdLookups.delete(key));
      this.#agentIdLookups.set(key, lookup);
    }
    return lookup;
  }

  /** The identity a registration's receipt shows (cached), or why it shows none. */
  #registered(chain: ChainKey, registry: Hex, address: Hex, hash: Hex, receipt: TransactionReceipt): AgentIdentity {
    const key = `${chain}:${address.toLowerCase()}`;
    this.#registering.delete(key);
    if (receipt.status !== "success") throw new Error(`the registration ${txUrl(chain, hash)} reverted`);
    const [registered] = parseEventLogs({ abi: [REGISTERED_EVENT], logs: receipt.logs, eventName: "Registered" });
    if (!registered) throw new Error(`the registration ${txUrl(chain, hash)} emitted no Registered event`);
    const identity: AgentIdentity = {
      chain,
      registry,
      address,
      agentId: registered.args.agentId.toString(),
      txHash: hash,
    };
    this.#identities.set(key, identity);
    this.#log(`registered ${address} on ${chain} as agent ${identity.agentId}: ${txUrl(chain, hash)}`);
    return identity;
  }

  /**
   * Whether the owner has a vault from the factory on any of the executor's chains, asking `first` first. A chain whose
   * RPC fails is skipped; only when no chain shows a vault and one could not answer does it throw.
   */
  async #ownsVault(owner: Hex, first: ChainKey): Promise<boolean> {
    let failure: unknown = null;
    for (const chain of [first, ...this.chains().filter((c) => c !== first)]) {
      const factory = this.#chains[chain]?.factory;
      if (!factory) continue;
      try {
        const vaults = await this.client(chain).readContract({
          address: factory,
          abi: FACTORY_ABI,
          functionName: "vaultsOf",
          args: [owner],
        });
        if (vaults.length > 0) return true;
      } catch (error) {
        failure ??= new Error(`could not read ${owner}'s vaults on ${chain}: ${errorText(error)}`);
      }
    }
    if (failure) throw failure;
    return false;
  }

  /**
   * The registered identity's agent id from the registry's `Registered` log, or null when the RPC cannot say. RPCs that
   * cap a log query's block range (the Hedera relay and Unichain's public RPC among them) refuse the whole history.
   * Then the block where the wallet's identity count first turned positive is found by reading the count at past
   * blocks, doubling the distance back from the newest block and then halving the gap, and only that block's window is
   * searched: a few dozen reads for a registration days old. An RPC that cannot read past blocks gets the newest
   * windows searched one by one instead, back about a day.
   */
  async #findAgentId(client: PublicClient, registry: Hex, agent: Hex): Promise<string | null> {
    const query = { address: registry, event: REGISTERED_EVENT, args: { owner: agent } } as const;
    const idIn = async (fromBlock: bigint, toBlock?: bigint) =>
      (await client.getLogs({ ...query, fromBlock, toBlock })).at(-1)?.args.agentId?.toString() ?? null;
    try {
      return await idIn(0n);
    } catch {
      // A capped range: search below.
    }
    let head: bigint;
    try {
      head = await client.getBlockNumber({ cacheTime: 0 });
    } catch {
      return null;
    }
    const heldAt = async (blockNumber: bigint): Promise<boolean> => {
      try {
        const held = await client.readContract({
          address: registry,
          abi: IDENTITY_ABI,
          functionName: "balanceOf",
          args: [agent],
          blockNumber,
        });
        return (held as bigint) > 0n;
      } catch (error) {
        // No registry code yet at that block: nothing held.
        if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionZeroDataError)) return false;
        throw error;
      }
    };
    try {
      // held(hi) is true; lo is -1 or a block where nothing was held.
      let hi = head;
      let lo = -1n;
      for (let back = AGENT_ID_WINDOW; ; back *= 2n) {
        const at = head >= back ? head - back : 0n;
        if (!(await heldAt(at))) {
          lo = at;
          break;
        }
        hi = at;
        if (at === 0n) break;
      }
      while (hi - lo > AGENT_ID_WINDOW) {
        const mid = (lo + hi) / 2n;
        if (await heldAt(mid)) hi = mid;
        else lo = mid;
      }
      return await idIn(lo + 1n, hi);
    } catch {
      // Past blocks cannot be read (a pruned node): search the newest windows below.
    }
    try {
      let to = head;
      for (let i = 0; i < AGENT_ID_WINDOWS; i++) {
        const from = to >= AGENT_ID_WINDOW ? to - AGENT_ID_WINDOW + 1n : 0n;
        const id = await idIn(from, to);
        if (id !== null || from === 0n) return id;
        to = from - 1n;
      }
    } catch {
      // The RPC cannot say.
    }
    return null;
  }

  // ----------------------------------------------------------------------------------------------------- sending

  #moveKey(vault: VaultSnapshot): string {
    return `${vault.chain}:${vault.vault.toLowerCase()}`;
  }

  /**
   * Sends a move for a vault from its owner's agent wallet, unless another move for that vault is still on its way:
   * until that one lands, a second one would pass simulation against the old state and then revert on chain, paying
   * gas (and, for a signed move, overwriting a good record with a failed one).
   */
  #sendMove(vault: VaultSnapshot, data: Hex, beforeSend: () => void): Promise<Hex> {
    const key = this.#moveKey(vault);
    return this.#serial(`move:${key}`, async () => {
      const moving = this.#moving.get(key);
      if (moving) {
        throw new Refusal("other", `another move for this vault is on its way (${txUrl(vault.chain, moving)})`);
      }
      const hash = await this.#send(vault.chain, this.#wallets.signer(vault.owner), vault.vault, data, beforeSend);
      this.#moving.set(key, hash);
      return hash;
    });
  }

  /**
   * Signs and sends one transaction from an agent wallet, one at a time per wallet and chain (nonces). `beforeSend`
   * runs before signing and again after it, right before the transaction leaves, so nothing sits between its last
   * check and the broadcast; it may still refuse the transaction (it must only check, as it runs twice). A failed send counts as not sent only when the
   * node answered with an error and the transaction's hash (known before sending) is still unknown after a few lookups;
   * a lost answer (timeout, dropped connection, a gateway error) or a lookup that cannot answer counts as sent, because
   * a second move is worse than a wrong "sent".
   */
  async #send(chain: ChainKey, account: LocalAccount, to: Hex, data: Hex, beforeSend?: () => void): Promise<Hex> {
    const link = this.#chains[chain];
    if (!link) throw new Refusal("other", `the executor has no RPC for ${chain}`);
    const client = this.client(chain);
    return this.#serial(`send:${chain}:${account.address.toLowerCase()}`, async () => {
      try {
        await client.call({ account: account.address, to, data });
      } catch (error) {
        const revert = revertDataFromError(error);
        if (revert) throw new Refusal("other", `the transaction reverts in simulation: ${decodeRevert(revert).reason}`);
        throw error;
      }
      const wallet = createWalletClient({ account, chain: link.chain, transport: link.transport });
      const gas = await client.estimateGas({ account: account.address, to, data });
      const prepared = await wallet.prepareTransactionRequest({
        account,
        chain: link.chain,
        to,
        data,
        gas: GAS_HEADROOM(gas),
      });
      const price = (prepared as { maxFeePerGas?: bigint; gasPrice?: bigint }).maxFeePerGas ?? prepared.gasPrice ?? 0n;
      const cost = GAS_HEADROOM(gas) * price;
      const balance = await client.getBalance({ address: account.address });
      if (balance < cost) {
        const unit = CHAINS[chain].nativeSymbol;
        throw new Refusal(
          "other",
          `the agent wallet ${account.address} holds ${formatEther(balance)} ${unit} and needs about ${formatEther(cost)} ${unit} for gas; the owner sends gas to it`,
        );
      }
      beforeSend?.();
      // biome-ignore lint/suspicious/noExplicitAny: the prepared request is exactly what signTransaction takes.
      const serialized = await wallet.signTransaction(prepared as any);
      // Signing is local but still takes time: a deadline may pass during it, so check once more (as the replayer does).
      beforeSend?.();
      const hash = keccak256(serialized);
      try {
        await client.sendRawTransaction({ serializedTransaction: serialized });
      } catch (error) {
        if (
          nodeAnswered(error) &&
          (await this.#knows(client, hash)) === false &&
          !(await this.#nonceUsed(client, account.address, prepared.nonce))
        ) {
          throw new Refusal("other", `the RPC refused the transaction: ${errorText(error)}`);
        }
        this.#log(`sending ${hash} on ${chain} failed (${errorText(error)}); treating it as sent`);
      }
      return hash;
    });
  }

  /**
   * Whether the node knows a transaction: looked up now and again after each of the lookup delays while it is not
   * found. False only when every lookup said "not found"; null when a lookup could not answer.
   */
  async #knows(client: PublicClient, hash: Hex): Promise<boolean | null> {
    for (let attempt = 0; ; attempt++) {
      const known = await client.getTransaction({ hash }).then(
        () => true,
        (lookup: unknown) => (lookup instanceof TransactionNotFoundError ? false : null),
      );
      const wait = this.#lookupDelays[attempt];
      if (known !== false || wait === undefined) return known;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  /**
   * Whether the wallet's confirmed nonce has passed `nonce`: something from the wallet (this transaction, as nothing else
   * sends from it meanwhile) took that slot. True when the RPC cannot say.
   */
  async #nonceUsed(client: PublicClient, address: Hex, nonce: number | undefined): Promise<boolean> {
    if (nonce === undefined) return true;
    const count = await client.getTransactionCount({ address, blockTag: "latest" }).catch(() => null);
    return count === null || count > nonce;
  }

  /**
   * One wait for a sent transaction's receipt. Null when the whole wait passed and the node does not know the
   * transaction (it never arrived, or was dropped): the wallet's next transaction then takes its nonce, so the two
   * cannot both land. Throws on anything else (an RPC error, a transaction still pending): it may still land.
   */
  async #landing(chain: ChainKey, hash: Hex, timeout: number): Promise<TransactionReceipt | null> {
    const client = this.client(chain);
    try {
      return await client.waitForTransactionReceipt({ hash, timeout });
    } catch (error) {
      if (error instanceof WaitForTransactionReceiptTimeoutError) {
        const known = await client.getTransaction({ hash }).then(
          () => true,
          (lookup: unknown) => (lookup instanceof TransactionNotFoundError ? false : null),
        );
        if (known === false) return null;
      }
      throw error;
    }
  }

  /**
   * Follows a sent move until the chain answers: its receipt, or the node no longer knowing it (`gone`). An RPC error
   * or a transaction still pending only means waiting again, and until then the vault takes no other move. After a
   * confirmed move, the vault's other pending approvals that no longer hold are marked superseded.
   */
  async #settle(
    chain: ChainKey,
    hash: Hex,
    record: { status: string; detail: string | null; settledAt?: string | null },
    vault: VaultSnapshot,
    tried: Tried,
    gone: () => void,
  ): Promise<void> {
    const key = this.#moveKey(vault);
    try {
      for (;;) {
        try {
          const receipt = await this.#landing(chain, hash, this.#receiptTimeout);
          if (!receipt) {
            gone();
            this.#log(`${txUrl(chain, hash)} never reached the chain`);
            return;
          }
          if (receipt.status === "success") await this.#supersedeStale(vault);
          // A wait that failed before is over: its note does not describe the answer.
          if (record.detail?.startsWith("no receipt yet: ")) record.detail = null;
          record.status = receipt.status === "success" ? "confirmed" : "reverted";
          if (receipt.status !== "success") record.detail = "the transaction reverted on chain";
          if ("settledAt" in record) record.settledAt = iso(this.#now());
          this.#log(`${record.status} ${txUrl(chain, hash)}`);
          // Reading why takes two more RPC calls: the vault is free for its next move meanwhile.
          if (receipt.status !== "success") void this.#reportReverted(chain, receipt, vault, tried);
          return;
        } catch (error) {
          record.detail = `no receipt yet: ${errorText(error)}`;
          await new Promise((resolve) => setTimeout(resolve, this.#receiptRetry));
        }
      }
    } finally {
      if (this.#moving.get(key) === hash) this.#moving.delete(key);
    }
  }

  /** Tells the `watchReverted` listeners of a sent move the chain reverted. Never throws (`#settle` does not wait). */
  async #reportReverted(chain: ChainKey, receipt: TransactionReceipt, vault: VaultSnapshot, tried: Tried) {
    if (this.#revertWatchers.size === 0) return;
    const hash = receipt.transactionHash;
    let revert: RevertedMove["revert"] = null;
    try {
      revert = await this.#whyReverted(chain, receipt);
    } catch (error) {
      this.#log(`no reason for the reverted ${txUrl(chain, hash)}: ${errorText(error)}`);
    }
    const move: RevertedMove = {
      meetingId: tried.meetingId,
      chain,
      vault: vault.vault,
      via: tried.via,
      from: { tickLower: vault.range.tickLower, tickUpper: vault.range.tickUpper },
      to: { tickLower: tried.to.tickLower, tickUpper: tried.to.tickUpper },
      txHash: hash,
      blockNumber: receipt.blockNumber.toString(),
      fee: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
      revert,
      at: iso(this.#now()),
    };
    for (const listener of this.#revertWatchers) {
      try {
        listener(move);
      } catch (error) {
        this.#log(`a reverted-move listener failed for ${txUrl(chain, hash)}: ${errorText(error)}`);
      }
    }
  }

  /**
   * Why a mined transaction reverted. With no trace API on the public RPCs, the transaction is run again as a call on
   * the state after its block: what stopped it there (a tier lowered, a price moved earlier in the block) is still
   * there, and the reverted transaction itself changed nothing. A transaction that used all its gas ran out of it.
   */
  async #whyReverted(chain: ChainKey, receipt: TransactionReceipt): Promise<RevertedMove["revert"]> {
    const client = this.client(chain);
    const tx = await client.getTransaction({ hash: receipt.transactionHash });
    if (receipt.gasUsed >= tx.gas) {
      return { error: "OutOfGas", origin: "unknown", reason: "The move ran out of gas" };
    }
    try {
      await client.call({
        account: tx.from,
        to: tx.to,
        data: tx.input,
        value: tx.value,
        blockNumber: receipt.blockNumber,
      });
      return null;
    } catch (error) {
      const data = revertDataFromError(error);
      if (!data || data === "0x") return null;
      const { error: name, origin, reason } = decodeRevert(data);
      return { error: name, origin, reason };
    }
  }

  /** The vault's move requests the owner made outside a meeting ("Adjust the range"), past deadlines marked. */
  #ownerRequests(chain: ChainKey, vault: Hex): SignatureRequestRecord[] {
    return [...this.#signatures.values()].filter((r) => {
      if (r.kind !== "move" || r.meetingId !== null || r.chain !== chain || !isAddressEqual(r.vault, vault))
        return false;
      this.#expire(r);
      return true;
    });
  }

  /** Those that still take an answer. */
  #ownerPending(chain: ChainKey, vault: Hex): SignatureRequestRecord[] {
    return this.#ownerRequests(chain, vault).filter((r) => r.status === "pending");
  }

  /**
   * Whether a waiting owner request is the same ask, still good to sign as it is: the same range, asked for the same
   * reason (the vault's tier and whether it is over the tier's limits, so the card offers the same answers), made at the
   * vault's nonce and range now (else the vault rejects the approval), with the pool price inside the window the owner
   * would sign and the swap's input within the vault's holdings (else the move reverts), and at least half of the
   * owner's time left by the later of this server's clock and the chain's (the vault checks the deadline against block
   * time). Anything else gets a fresh request.
   */
  #stillAsks(r: SignatureRequestRecord, vault: VaultSnapshot, to: TickRange, overLimit: boolean): boolean {
    if (!r.move || !sameRange(r.move.to, to)) return false;
    if (r.fromTier !== vault.tier || r.move.overLimit !== overLimit) return false;
    if (r.move.nonce !== vault.nonce.toString() || !sameRange(r.move.from, vault.range)) return false;
    const m = r.move.typedData.message;
    const price = vault.pool.sqrtPriceX96;
    if (price < BigInt(m.minSqrtPriceX96) || price > BigInt(m.maxSqrtPriceX96)) return false;
    const have = m.zeroForOne ? vault.holdings.amount0 : vault.holdings.amount1;
    if (BigInt(m.amountIn) > have) return false;
    const clock = Math.max(this.#now(), Number(vault.timestamp) * 1000);
    return Date.parse(r.deadline) - clock >= (Number(this.#ttl) * 1000) / 2;
  }

  /**
   * Marks the owner's other waiting requests for this vault superseded once `keep` is the one to sign (read now, so
   * one that came back to pending meanwhile is included). Each waits for an answer on its way (a signature being
   * checked or sent holds the request's lock): one that left meanwhile stands, and the vault's move then outdates `keep`
   * instead (`#supersedeStale`); one that comes back later finds `keep` and is superseded then (`#reopen`).
   */
  async #supersedeOwnerPicks(keep: SignatureRequestRecord, vault: VaultSnapshot, to: TickRange): Promise<void> {
    for (const r of this.#ownerPending(keep.chain, keep.vault)) {
      if (r === keep) continue;
      await this.#serial(`signature:${r.id}`, async () => {
        this.#expire(r);
        if (r.status !== "pending" || !r.move) return;
        r.status = "superseded";
        r.detail =
          r.move.nonce !== vault.nonce.toString() || !sameRange(r.move.from, vault.range)
            ? "the vault moved after the request, so this approval no longer holds"
            : sameRange(r.move.to, to)
              ? "a fresh request for this range replaced it; the newer request is the one to sign"
              : "you picked another range since; the newer request is the one to sign";
        this.#log(`superseded ${r.id} (move) for ${r.chain}:${r.vault}: ${r.detail}`);
      });
    }
  }

  /**
   * A sent answer whose transaction never reached the chain takes an answer again (`detail` says why), unless it is an
   * owner request and the owner has another one waiting or on its way (they picked again while it was out): then it is
   * superseded, so one card waits.
   */
  #reopen(record: SignatureRequestRecord, detail: string): void {
    const replaced =
      record.kind === "move" &&
      record.meetingId === null &&
      this.#ownerRequests(record.chain, record.vault).some(
        (r) => r !== record && (r.status === "pending" || r.status === "sent"),
      );
    if (replaced) {
      record.status = "superseded";
      record.detail = "you picked another range while this move was on its way; the newer request is the one to sign";
      return;
    }
    record.status = "pending";
    record.detail = detail;
    this.#expire(record);
  }

  /** Marks the vault's pending move approvals superseded when its nonce or range moved past them. */
  async #supersedeStale(vault: VaultSnapshot): Promise<void> {
    const pending = [...this.#signatures.values()].filter(
      (r) => r.status === "pending" && r.move && r.chain === vault.chain && isAddressEqual(r.vault, vault.vault),
    );
    if (pending.length === 0) return;
    const now = await readVault(this.client(vault.chain), vault.chain, vault.vault).catch(() => null);
    if (!now) return;
    for (const r of pending) {
      if (
        r.status === "pending" &&
        r.move &&
        (now.nonce.toString() !== r.move.nonce || !sameRange(now.range, r.move.from))
      ) {
        r.status = "superseded";
        r.detail = "the vault moved after the request, so this approval no longer holds";
      }
    }
  }

  /** Runs `fn` after every earlier call with the same key has ended; the key is forgotten once its queue is empty. */
  #serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, tail);
    void tail.then(() => {
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    });
    return run;
  }
}

/** The `MoveRequest` inside a request's typed data (JSON strings back to integers). */
function typedMessageToRequest(m: ReturnType<typeof typedDataJson>["message"]): MoveRequest {
  return {
    tickLower: m.tickLower,
    tickUpper: m.tickUpper,
    swap: { zeroForOne: m.zeroForOne, amountIn: BigInt(m.amountIn), minAmountOut: BigInt(m.minAmountOut) },
    minSqrtPriceX96: BigInt(m.minSqrtPriceX96),
    maxSqrtPriceX96: BigInt(m.maxSqrtPriceX96),
  };
}

/**
 * Whether a failed request got a JSON-RPC error answer from the node (it read the request and said no), as opposed to
 * no answer at all: a timeout, a dropped connection or a gateway's HTTP error, after which the request may have arrived.
 */
export function nodeAnswered(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  return (
    error.walk((e) => e instanceof RpcRequestError || (e instanceof RpcError && !(e instanceof UnknownRpcError))) !==
    null
  );
}

const EXPLORERS = Object.values(CHAINS).map((c) => c.explorerUrl);

/**
 * The first line of an error's short message, with the node's own words when viem keeps them apart (`details`, such as
 * "nonce too low"): never the RPC URL or request body viem puts in the full message. Any other URL keeps only its
 * origin (an RPC URL's path or query may hold an API key), except explorer links.
 */
export function errorText(error: unknown): string {
  const text =
    error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
  let line = text.split("\n")[0] || "unknown error";
  const details = error instanceof BaseError ? error.details?.split("\n")[0]?.slice(0, 200) : undefined;
  if (details && !line.includes(details)) line = `${line} (${details})`;
  return line.replace(/https?:\/\/[^\s"'<>()]+/g, (url) => {
    if (EXPLORERS.some((base) => url.startsWith(`${base}/`))) return url;
    try {
      return `${new URL(url).origin}/…`;
    } catch {
      return "<url>";
    }
  });
}
