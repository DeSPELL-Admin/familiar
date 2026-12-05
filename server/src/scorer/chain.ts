/**
 * The scorer on the chains (DES-828): reads vaults, pools and move transactions, and writes tier changes with the
 * scorer key (the `scorer` every FamiliarVault takes from its factory).
 *
 * Only vaults the configured factory created are touched. A tier write first reads the tier again and goes only when
 * it is still the one the step was decided from, then simulates, sends, and reports what the transaction's
 * `TierChanged` event says actually happened (the contract has no "expected from" argument, so an owner change landing
 * in the same moment can still change what the step does; the scorer handles that from the event).
 */
import type { ChainKey, Hex, TickRange, Tier } from "@familiar/shared";
import {
  type Chain,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  isAddressEqual,
  type LocalAccount,
  type PublicClient,
  parseAbi,
  parseEventLogs,
  type TransactionReceipt,
  type Transport,
} from "viem";
import { FACTORY_ABI, readVault, VAULT_ABI, type VaultSnapshot } from "../executor/vault.ts";
import type { BaseCurrency } from "../replayer/pool-math.ts";
import { erc20Abi } from "../replayer/v4.ts";
import { inSenderLane } from "../sender-lane.ts";
import { uncollectedFees } from "./fees.ts";
import type {
  MoveFacts,
  OwnerTransaction,
  PoolFacts,
  ScorerChain,
  TierSource,
  TierState,
  TierTx,
  VaultPosition,
} from "./scorer.ts";

export const SCORER_VAULT_ABI = [
  ...VAULT_ABI,
  ...parseAbi([
    "function tierCeiling() view returns (uint8)",
    "function tierSource() view returns (uint8)",
    "function scorer() view returns (address)",
    "function setTier(uint8 newTier)",
    "function setTierByScore(uint8 newTier)",
    "function lowerTierForOwner(uint8 newTier)",
    "event TierChanged(uint8 from, uint8 to, uint8 indexed source)",
    "error NotOwner()",
    "error NotScorer()",
    "error TierRaiseNotAllowed(uint8 tier, uint8 ceiling)",
    "error TierNotLowered(uint8 newTier, uint8 tier)",
  ]),
] as const;

const SOURCES: readonly TierSource[] = ["owner", "score", "owner-request"];

/** The tier was not the one a step was decided from when the scorer was about to write it. Nothing was sent. */
export class TierMoved extends Error {
  override readonly name = "TierMoved";
  readonly tier: Tier;

  constructor(expected: Tier, tier: Tier) {
    super(`the vault's tier is Tier ${tier}, not Tier ${expected}, so the scorer's step was not sent`);
    this.tier = tier;
  }
}

export interface ScorerChainLink {
  chain: Chain;
  transport: Transport;
  /** The FamiliarVaultFactory whose vaults the scorer serves. */
  factory: Hex;
  /** Which currency the pool's reference price is quoted for (the collector's pool spec); the other is the USD quote. */
  base: BaseCurrency;
}

export interface ViemScorerChainOptions {
  account: LocalAccount;
  chains: Partial<Record<ChainKey, ScorerChainLink>>;
  /** How long a tier write waits for its receipt (default 3 minutes). */
  receiptTimeoutMs?: number;
}

export class ViemScorerChain implements ScorerChain {
  readonly #account: LocalAccount;
  readonly #links: Partial<Record<ChainKey, ScorerChainLink>>;
  readonly #timeout: number;
  readonly #clients = new Map<ChainKey, PublicClient>();
  readonly #known = new Set<string>();
  readonly #decimals = new Map<string, number>();
  readonly #sending = new Map<ChainKey, Promise<unknown>>();

  constructor(options: ViemScorerChainOptions) {
    this.#account = options.account;
    this.#links = options.chains;
    this.#timeout = options.receiptTimeoutMs ?? 180_000;
  }

  get address(): Hex {
    return this.#account.address;
  }

  chains(): ChainKey[] {
    return Object.keys(this.#links) as ChainKey[];
  }

  client(chain: ChainKey): PublicClient {
    let client = this.#clients.get(chain);
    if (!client) {
      const link = this.#link(chain);
      client = createPublicClient({ chain: link.chain, transport: link.transport }) as PublicClient;
      this.#clients.set(chain, client);
    }
    return client;
  }

  #link(chain: ChainKey): ScorerChainLink {
    const link = this.#links[chain];
    if (!link) throw new Error(`the scorer is off on ${chain}`);
    return link;
  }

  /** Throws unless the factory created the vault. */
  async #ours(chain: ChainKey, vault: Hex): Promise<void> {
    const key = `${chain}:${vault.toLowerCase()}`;
    if (this.#known.has(key)) return;
    const link = this.#link(chain);
    const ok = (await this.client(chain).readContract({
      address: link.factory,
      abi: FACTORY_ABI,
      functionName: "isVault",
      args: [vault],
    })) as boolean;
    if (!ok) throw new Error(`${vault} is not a vault of the factory ${link.factory} on ${chain}`);
    this.#known.add(key);
  }

  async #read(chain: ChainKey, vault: Hex, blockNumber?: bigint): Promise<VaultSnapshot> {
    await this.#ours(chain, vault);
    return readVault(this.client(chain), chain, vault, blockNumber);
  }

  async pool(chain: ChainKey, vault: Hex): Promise<PoolFacts> {
    const v = await this.#read(chain, vault);
    // v4 marks a dynamic fee with the top bit of the 24-bit fee; the factory refuses those, so this is a guard only.
    if (v.pool.fee >= 0x800000) throw new Error(`the pool of ${vault} has a dynamic fee`);
    const [decimals0, decimals1] = await Promise.all([
      this.#tokenDecimals(chain, v.pool.token0),
      this.#tokenDecimals(chain, v.pool.token1),
    ]);
    return {
      poolId: v.pool.id,
      decimals0,
      decimals1,
      feeRate: v.pool.fee / 1_000_000,
      quote: this.#link(chain).base === "currency0" ? "token1" : "token0",
    };
  }

  async #tokenDecimals(chain: ChainKey, token: Hex): Promise<number> {
    const key = `${chain}:${token.toLowerCase()}`;
    let d = this.#decimals.get(key);
    if (d === undefined) {
      d = Number(await this.client(chain).readContract({ address: token, abi: erc20Abi, functionName: "decimals" }));
      this.#decimals.set(key, d);
    }
    return d;
  }

  async tiers(chain: ChainKey, vault: Hex): Promise<TierState> {
    await this.#ours(chain, vault);
    const client = this.client(chain);
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const read = (functionName: string) =>
      client.readContract({ address: vault, abi: SCORER_VAULT_ABI, functionName, blockNumber } as never);
    const [tier, ceiling, source, owner] = await Promise.all([
      read("tier"),
      read("tierCeiling"),
      read("tierSource"),
      read("owner"),
    ]);
    return {
      tier: Number(tier) as Tier,
      ceiling: Number(ceiling) as Tier,
      source: SOURCES[Number(source)] ?? "owner",
      owner: owner as Hex,
      block: blockNumber,
    };
  }

  async position(chain: ChainKey, vault: Hex): Promise<VaultPosition> {
    return this.#withFees(chain, await this.#read(chain, vault));
  }

  /** The position with the fees it earned and has not collected, counted as tokens the vault holds (fees.ts). */
  async #withFees(chain: ChainKey, v: VaultSnapshot): Promise<VaultPosition> {
    const p = positionOf(v);
    if (!v.hasRange || v.liquidity === 0n) return p;
    const fees = await uncollectedFees(this.client(chain), v.pool.manager, v.pool.id, v.vault, v.range, v.blockNumber);
    return { ...p, idle0: p.idle0 + fees.amount0, idle1: p.idle1 + fees.amount1 };
  }

  async moveFacts(chain: ChainKey, vault: Hex, txHash: Hex): Promise<MoveFacts> {
    await this.#ours(chain, vault);
    const client = this.client(chain);
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") throw new Error(`move ${txHash} reverted`);
    const [moved] = parseEventLogs({ abi: SCORER_VAULT_ABI, eventName: "Rebalanced", logs: receipt.logs }).filter((l) =>
      isAddressEqual(l.address, vault),
    );
    if (!moved) throw new Error(`transaction ${txHash} has no Rebalanced event from ${vault}`);
    const block = receipt.blockNumber;
    const [before, after] = await Promise.all([this.#read(chain, vault, block - 1n), this.#read(chain, vault, block)]);
    const a = moved.args;
    return {
      txHash,
      at: Number(after.timestamp) * 1000,
      from: { tickLower: Number(a.fromLower), tickUpper: Number(a.fromUpper) },
      to: { tickLower: Number(a.toLower), tickUpper: Number(a.toUpper) },
      valueBefore: a.vaultValue,
      // The move collected the old position's fees; holding would have kept them.
      before: await this.#withFees(chain, before),
      after: positionOf(after),
    };
  }

  setTierByScore(chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx> {
    return this.#write(chain, vault, "setTierByScore", to, async (tier) => {
      if (tier !== from) throw new TierMoved(from, tier);
    });
  }

  lowerTierForOwner(chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx> {
    return this.#write(chain, vault, "lowerTierForOwner", to, async (tier) => {
      if (tier !== from) throw new TierMoved(from, tier);
    });
  }

  /** One tier write per chain at a time (the scorer key's nonces), after a fresh check and a simulation. */
  #write(
    chain: ChainKey,
    vault: Hex,
    functionName: "setTierByScore" | "lowerTierForOwner",
    to: Tier,
    check: (tier: Tier) => Promise<void>,
  ): Promise<TierTx> {
    const previous = this.#sending.get(chain) ?? Promise.resolve();
    const run = previous.then(
      () => this.#send(chain, vault, functionName, to, check),
      () => this.#send(chain, vault, functionName, to, check),
    );
    this.#sending.set(
      chain,
      run.catch(() => undefined),
    );
    return run;
  }

  async #send(
    chain: ChainKey,
    vault: Hex,
    functionName: "setTierByScore" | "lowerTierForOwner",
    to: Tier,
    check: (tier: Tier) => Promise<void>,
  ): Promise<TierTx> {
    const state = await this.tiers(chain, vault);
    await check(state.tier);
    const client = this.client(chain);
    const link = this.#link(chain);
    const { request } = await client.simulateContract({
      account: this.#account,
      address: vault,
      abi: SCORER_VAULT_ABI,
      functionName,
      args: [to],
    } as never);
    // The estimate plus 20%, as the executor and the reputation writer do (Hedera charges at least 80% of the limit).
    const estimate = await client.estimateContractGas({
      account: this.#account,
      address: vault,
      abi: SCORER_VAULT_ABI,
      functionName,
      args: [to],
    } as never);
    const wallet = createWalletClient({ account: this.#account, chain: link.chain, transport: link.transport });
    // The replayer may send from this key too: one transaction at a time, from its nonce to its receipt.
    const { hash, receipt } = await inSenderLane(link.chain.id, this.#account.address, async () => {
      const hash = await wallet.writeContract({ ...(request as object), gas: (estimate * 12n) / 10n } as never);
      return { hash, receipt: await client.waitForTransactionReceipt({ hash, timeout: this.#timeout }) };
    });
    if (receipt.status !== "success") throw new Error(`${functionName}(${to}) reverted (${hash})`);
    // No event: the vault was already at `to` when the transaction ran, so nothing changed.
    return tierChangeIn(receipt, vault) ?? { txHash: hash, from: to, to, source: "score", block: receipt.blockNumber };
  }

  async ownerTierTx(chain: ChainKey, vault: Hex, txHash: Hex): Promise<TierTx> {
    await this.#ours(chain, vault);
    const client = this.client(chain);
    const [receipt, tx] = await Promise.all([
      client.getTransactionReceipt({ hash: txHash }),
      client.getTransaction({ hash: txHash }),
    ]);
    if (receipt.status !== "success") throw new Error(`transaction ${txHash} reverted`);
    if (!tx.to || !isAddressEqual(tx.to, vault)) throw new Error(`transaction ${txHash} was not sent to ${vault}`);
    const owner = (await client.readContract({ address: vault, abi: SCORER_VAULT_ABI, functionName: "owner" })) as Hex;
    if (!isAddressEqual(tx.from, owner)) throw new Error(`transaction ${txHash} was not sent by the vault's owner`);
    const change = tierChangeIn(receipt, vault);
    if (change?.source !== "owner") throw new Error(`transaction ${txHash} did not change the tier`);
    return change;
  }

  async raiseTransaction(chain: ChainKey, vault: Hex, to: Tier): Promise<OwnerTransaction> {
    await this.#ours(chain, vault);
    const client = this.client(chain);
    const [owner, chainId] = await Promise.all([
      client.readContract({ address: vault, abi: SCORER_VAULT_ABI, functionName: "owner" }) as Promise<Hex>,
      client.getChainId(),
    ]);
    return {
      chainId,
      from: owner,
      to: vault,
      data: encodeFunctionData({ abi: SCORER_VAULT_ABI, functionName: "setTier", args: [to] }),
      value: "0",
    };
  }
}

/** The vault's `TierChanged` in a receipt, if it has one (the last, when a call changed the tier twice). */
export function tierChangeIn(receipt: TransactionReceipt, vault: Hex): TierTx | null {
  const events = parseEventLogs({ abi: SCORER_VAULT_ABI, eventName: "TierChanged", logs: receipt.logs }).filter((l) =>
    isAddressEqual(l.address, vault),
  );
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) return null;
  return {
    txHash: receipt.transactionHash,
    from: Number(first.args.from) as Tier,
    to: Number(last.args.to) as Tier,
    source: SOURCES[Number(last.args.source)] ?? "owner",
    block: receipt.blockNumber,
  };
}

function positionOf(v: VaultSnapshot): VaultPosition {
  const range: TickRange = v.hasRange ? v.range : { tickLower: 0, tickUpper: 0 };
  return {
    range,
    liquidity: v.liquidity,
    idle0: v.idle.amount0,
    idle1: v.idle.amount1,
    sqrtPriceX96: v.pool.sqrtPriceX96,
    at: Number(v.timestamp) * 1000,
    block: v.blockNumber,
  };
}
