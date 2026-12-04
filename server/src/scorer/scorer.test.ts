import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ChainKey,
  decisionEntry,
  type Hex,
  type MeetingRecord,
  type TickRange,
  type Tier,
} from "@familiar/shared";
import { Council } from "../agents/council.ts";
import { demoModel } from "../agents/fake.ts";
import { type QuoteToken, tickToPrice } from "../agents/math.ts";
import { cooldown, NOW, type Scenario, spike, trendMove, VAULT } from "../agents/scenarios.ts";
import type { FeedbackReceipt } from "../erc8004/reputation.ts";
import type { ExecutionRecord, SignatureRequestRecord } from "../executor/executor.ts";
import { HcsLog } from "../hcs/log.ts";
import { MemoryTopic } from "../hcs/memory.ts";
import { MirrorTopicReader } from "../hcs/mirror.ts";
import { priceToSqrtPriceX96 } from "../replayer/pool-math.ts";
import { TierMoved } from "./chain.ts";
import { executorExecutions } from "./index.ts";
import { ladderStep } from "./ladder.ts";
import { MemoryReputation } from "./memory-reputation.ts";
import { compare, type Position, type PricePath, positionFromValue, runPosition } from "./model.ts";
import { RESTORED, type ScoreEvidence } from "./restore.ts";
import {
  type ExecutionLookup,
  type MoveExecution,
  type MoveFacts,
  type OwnerTransaction,
  originalProposal,
  type PoolFacts,
  parseHcsRef,
  type RawPathPoint,
  Scorer,
  type ScorerChain,
  type SwapPath,
  type TierSource,
  type TierState,
  type TierTx,
  type VaultPosition,
  type VaultView,
} from "./scorer.ts";

const TOPIC = "0.0.11718992";
const PAYER = "0.0.11716147";
const OWNER: Hex = "0x00000000000000000000000000000000000000aa";
const D = { decimals0: 18, decimals1: 6 };
const HORIZON = 8 * 60_000;
const P0 = 2990;
const VALUE = 10_000;

// --------------------------------------------------------------------------------------------------------- the fakes

function hash(n: number): Hex {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function vaultPosition(range: TickRange, valueUsd: number, price: number, at: number, block = 0n): VaultPosition {
  const p = positionFromValue(valueUsd, price, tickToPrice(range.tickLower, D), tickToPrice(range.tickUpper, D));
  return {
    range,
    liquidity: BigInt(Math.round(p.liquidity * 1e12)),
    idle0: 0n,
    idle1: 0n,
    sqrtPriceX96: priceToSqrtPriceX96(price, D.decimals0, D.decimals1),
    at,
    block,
  };
}

interface FakeVault {
  tier: Tier;
  ceiling: Tier;
  source: TierSource;
  owner: Hex;
  position: VaultPosition;
}

/** The vault contract's tier rules (FamiliarVault), in memory. */
class FakeChain implements ScorerChain {
  readonly vaults = new Map<string, FakeVault>();
  readonly moves = new Map<string, MoveFacts>();
  /** Which vault made each move. */
  readonly movedBy = new Map<string, string>();
  readonly ownerTxs = new Map<string, TierTx>();
  readonly writes: { fn: string; from: Tier; to: Tier }[] = [];
  /** The pool's USD-like token: token0 when the base is currency1 (the Hedera demo pool's order). */
  quote: QuoteToken = "token1";
  /** Runs between the scorer's tier check and its transaction (a race). */
  beforeWrite: (() => void) | null = null;
  /** Runs once right after the next tier read (a change that lands just after the scorer looked). */
  afterRead: (() => void) | null = null;
  /** The next writes fail before sending, one error each. */
  fails: Error[] = [];
  /** The next tier read fails. */
  failRead: Error | null = null;
  /** The next scorer write lands on chain, then fails for the scorer (a receipt it never saw). */
  landThenFail: Error | null = null;
  #n = 0;

  readonly poolId: Hex;

  constructor(poolId: Hex) {
    this.poolId = poolId;
  }

  add(vault: Hex, tier: Tier, ceiling: Tier, range: TickRange): void {
    this.vaults.set(vault.toLowerCase(), {
      tier,
      ceiling,
      source: "owner",
      owner: OWNER,
      position: vaultPosition(range, VALUE, P0, NOW),
    });
  }

  v(vault: Hex): FakeVault {
    const v = this.vaults.get(vault.toLowerCase());
    if (!v) throw new Error(`no vault ${vault}`);
    return v;
  }

  /** A confirmed move: the vault leaves `from` for `to` at `at`, paying `costShare` of its value. */
  move(vault: Hex, from: TickRange, to: TickRange, at: number, costShare = 0.001): Hex {
    const txHash = hash(++this.#n);
    const before = { ...vaultPosition(from, VALUE, P0, at - 1000, BigInt(this.#n - 1)) };
    const after = vaultPosition(to, VALUE * (1 - costShare), P0, at, BigInt(this.#n));
    this.moves.set(txHash, { txHash, at, from, to, valueBefore: BigInt(VALUE * 1e6), before, after });
    this.movedBy.set(txHash, vault.toLowerCase());
    this.v(vault).position = after;
    return txHash;
  }

  /** The chain's latest block: every transaction here is one block. */
  get block(): bigint {
    return BigInt(this.#n);
  }

  ownerSetTier(vault: Hex, to: Tier): Hex {
    const v = this.v(vault);
    const txHash = hash(++this.#n);
    this.ownerTxs.set(txHash, { txHash, from: v.tier, to, source: "owner", block: this.block });
    v.tier = to;
    v.source = "owner";
    return txHash;
  }

  async pool(): Promise<PoolFacts> {
    return { poolId: this.poolId, ...D, feeRate: 0.003, quote: this.quote };
  }

  async tiers(_chain: ChainKey, vault: Hex): Promise<TierState> {
    if (this.failRead) {
      const error = this.failRead;
      this.failRead = null;
      throw error;
    }
    const v = this.v(vault);
    const state: TierState = { tier: v.tier, ceiling: v.ceiling, source: v.source, owner: v.owner, block: this.block };
    const after = this.afterRead;
    this.afterRead = null;
    after?.();
    return state;
  }

  async position(_chain: ChainKey, vault: Hex): Promise<VaultPosition> {
    return this.v(vault).position;
  }

  async moveFacts(_chain: ChainKey, _vault: Hex, txHash: Hex): Promise<MoveFacts> {
    const facts = this.moves.get(txHash);
    if (!facts) throw new Error(`no move ${txHash}`);
    return facts;
  }

  async setTierByScore(_chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx> {
    const v = this.#write(vault, from);
    this.writes.push({ fn: "setTierByScore", from: v.tier, to });
    const current = v.tier;
    if (to === current) return { txHash: hash(++this.#n), from: to, to, source: "score", block: this.block };
    if (to > current && (to !== current + 1 || to > v.ceiling)) throw new Error("TierRaiseNotAllowed");
    v.tier = to;
    v.source = "score";
    const tx: TierTx = { txHash: hash(++this.#n), from: current, to, source: "score", block: this.block };
    const lost = this.landThenFail;
    this.landThenFail = null;
    if (lost) throw lost;
    return tx;
  }

  async lowerTierForOwner(_chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx> {
    const v = this.#write(vault, from);
    this.writes.push({ fn: "lowerTierForOwner", from: v.tier, to });
    if (to >= v.tier) throw new Error("TierNotLowered");
    const current = v.tier;
    v.tier = to;
    v.source = "owner-request";
    return { txHash: hash(++this.#n), from: current, to, source: "owner-request", block: this.block };
  }

  #write(vault: Hex, from: Tier): FakeVault {
    const v = this.v(vault);
    const error = this.fails.shift();
    if (error) throw error;
    if (v.tier !== from) throw new TierMoved(from, v.tier);
    const race = this.beforeWrite;
    this.beforeWrite = null;
    race?.();
    return v;
  }

  async ownerTierTx(_chain: ChainKey, _vault: Hex, txHash: Hex): Promise<TierTx> {
    const tx = this.ownerTxs.get(txHash);
    if (!tx) throw new Error(`transaction ${txHash} did not change the tier`);
    return tx;
  }

  async raiseTransaction(_chain: ChainKey, vault: Hex, to: Tier): Promise<OwnerTransaction> {
    return { chainId: 1301, from: OWNER, to: vault, data: `0x0000000${to}`, value: "0" };
  }
}

/** Price paths keyed by their start time: evenly spaced swaps over the window. */
class FakeHistory {
  readonly paths = new Map<number, number[]>();
  readThrough = Number.POSITIVE_INFINITY;
  coveredFrom = 0;
  readonly afterBlocks: (bigint | undefined)[] = [];

  swapPath(_chain: ChainKey, _poolId: Hex, from: number, to: number, afterBlock?: bigint): SwapPath {
    this.afterBlocks.push(afterBlock);
    if (this.readThrough < to) return { status: "wait", reason: "not read yet" };
    if (from < this.coveredFrom) return { status: "missing", reason: "pruned" };
    const prices = this.paths.get(from) ?? [P0];
    const points: RawPathPoint[] = prices.map((price, i) => ({
      t: from + ((i + 1) * (to - from)) / prices.length,
      price,
      volumeUsd: 500,
      // Deep pool: fees are a rounding error next to the price.
      liquidity: 10n ** 30n,
    }));
    return { status: "ok", startPrice: P0, points };
  }
}

const UP = [3000, 3020, 3040, 3060, 3080];
const FLAT = [P0, P0, P0];
const DOWN = [2950, 2880, 2800, 2720, 2650];

async function meeting(make: () => Scenario): Promise<MeetingRecord> {
  const s = make();
  return new Council({ ports: s.world.ports(), model: demoModel(), now: () => NOW }).meet(s.request);
}

function copy(base: MeetingRecord, id: string): MeetingRecord {
  const m = structuredClone(base);
  m.id = id;
  m.decision.meetingId = id;
  return m;
}

async function harness(tier: Tier, ceiling: Tier) {
  const base = await meeting(trendMove);
  const d = base.decision;
  const chain = new FakeChain(d.poolId);
  chain.add(d.vault, tier, ceiling, d.from);
  const history = new FakeHistory();
  const executions = new Map<string, MoveExecution>();
  const topic = new MemoryTopic({ payer: PAYER });
  const log = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test/",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
  });
  const notices: string[] = [];
  const clock = { now: NOW };
  const reputation = new MemoryReputation(() => clock.now);
  /** Every scorer's results, the first process's and each restarted one's: what the registry holds. */
  const reputations = [reputation];
  /** Every result written, by every process: a score written twice shows here. */
  const given = () =>
    reputations.flatMap((r) =>
      r.given.map((g, i) => ({ ...g, receipt: r.receipts[i] as FeedbackReceipt, at: r.givenAt[i] as number })),
    );
  /** What the chain keeps: the scorer's ERC-8004 results (with their HCS message) and the vault's moves. */
  const evidence: ScoreEvidence = {
    async feedback(_chain, since) {
      return given()
        .map((g) => ({
          chain: g.chain,
          agent: g.agent,
          vault: g.vault,
          value: Number(g.value) / 10 ** g.decimals,
          topicId: g.record.topicId,
          sequenceNumber: g.record.sequenceNumber,
          receipt: g.receipt,
          at: g.at,
        }))
        .filter((f) => f.at >= since);
    },
    async moves(_chain, vault, since) {
      return [...chain.moves.values()]
        .filter((m) => chain.movedBy.get(m.txHash) === vault.toLowerCase() && m.at >= since)
        .sort((a, b) => a.at - b.at)
        .map((m) => ({ txHash: m.txHash, at: m.at, from: m.from, to: m.to }));
    },
  };
  const scorer = new Scorer({
    chain,
    history,
    executions: { move: async (_c, _v, id) => executions.get(id) ?? { status: "pending" } },
    horizonMs: { "unichain-sepolia": HORIZON },
    log,
    reputation,
    identity: async () => "7",
    notify: async (_c, _v, text) => {
      notices.push(text);
    },
    now: () => clock.now,
    logLine: () => {},
  });
  /**
   * A new scorer as after a restart: nothing in memory (its ERC-8004 writer included), and the executor that restarted
   * with it knows no earlier move. `noResults`: the chain holds none of the scorer's results (reputation was off).
   * `moves`: reads the vault's moves instead of the chain (a feed that fails, say).
   */
  const restart = (
    lookup: ExecutionLookup = { move: async () => ({ status: "pending" }) },
    over: { noResults?: boolean; moves?: ScoreEvidence["moves"] } = {},
  ) => {
    const fresh = new MemoryReputation(() => clock.now);
    reputations.push(fresh);
    return new Scorer({
      chain,
      history,
      executions: lookup,
      horizonMs: { "unichain-sepolia": HORIZON },
      log,
      reputation: fresh,
      identity: async () => "7",
      notify: async (_c, _v, text) => {
        notices.push(text);
      },
      now: () => clock.now,
      logLine: () => {},
      evidence: {
        feedback: over.noResults ? async () => [] : evidence.feedback,
        moves: over.moves ?? evidence.moves,
      },
    });
  };
  let n = 0;
  /** One executed move of the trend scenario (changed by `edit`, if given), scored on `prices`. */
  const scoredMove = async (prices: number[], over: { costShare?: number; edit?: (m: MeetingRecord) => void } = {}) => {
    const m = copy(base, `move-${++n}`);
    over.edit?.(m);
    const at = clock.now;
    const txHash = chain.move(d.vault, m.decision.from, m.decision.to as TickRange, at, over.costShare);
    executions.set(m.decision.meetingId, { status: "confirmed", txHash });
    history.paths.set(at, prices);
    const { ref } = await log.logDecision(m);
    const record = await scorer.observe(m, ref);
    await scorer.tick();
    clock.now += HORIZON;
    await scorer.tick();
    clock.now += 60_000;
    return record;
  };
  return {
    base,
    chain,
    history,
    executions,
    log,
    reader,
    reputation,
    notices,
    clock,
    scorer,
    scoredMove,
    restart,
    given,
    vault: d.vault,
  };
}

async function tierEntries(reader: MirrorTopicReader) {
  await reader.poll();
  return reader.vault("unichain-sepolia", VAULT).tierChanges.map((e) => e.entry.change);
}

// ------------------------------------------------------------------------------------------------------------- model

test("the same position on both sides compares to zero; a counterfactual earns fees against everyone else", () => {
  const range = { Pa: 2800, Pb: 3100 };
  const p = positionFromValue(10_000, P0, range.Pa, range.Pb);
  const path = {
    from: 0,
    to: 10,
    startPrice: P0,
    points: [{ t: 5, price: 3000, volumeUsd: 1000, liquidity: p.liquidity * 3 }],
  };
  const terms = { feeRate: 0.003, quote: "token1" as const };
  assert.equal(compare(p, p, 10_000, path, terms, p).difference, 0);
  // In the pool: 3L active of which L is ours, so we earn a third of the fee.
  assert.ok(Math.abs(runPosition(p, path, terms, p).feesUsd - 1) < 1e-9);
  // A twin of ours that was not in the pool weighs against the other 2L: a third of the fee too, not a quarter.
  assert.ok(Math.abs(runPosition(p, path, terms, p).feesUsd - runPosition({ ...p }, path, terms, p).feesUsd) < 1e-9);
});

test("the comparison is the same whichever pool currency the base is: a mirrored pool scores the same", () => {
  // Base currency0 (quote token1): the moved position rides a rise the held one missed, with idle tokens on both sides.
  const moved: Position = { ...positionFromValue(9_000, 2600, 2550, 2700), idle0: 0.2, idle1: 400 };
  const held: Position = { ...positionFromValue(9_500, 2600, 2400, 2560), idle0: 0, idle1: 500 };
  const path: PricePath = {
    from: 0,
    to: 40,
    startPrice: 2600,
    points: [2590, 2620, 2680, 2650].map((price, i) => ({
      t: (i + 1) * 10,
      price,
      volumeUsd: 2000,
      liquidity: moved.liquidity * 4,
    })),
  };
  const asIs = compare(moved, held, 10_000, path, { feeRate: 0.003, quote: "token1" }, moved);
  // The same pool with the base as currency1 (quote token0): prices turned around, ranges mirrored, idle tokens
  // swapped; liquidity is the same number either way.
  const mirror = (p: Position): Position => ({
    Pa: 1 / p.Pb,
    Pb: 1 / p.Pa,
    liquidity: p.liquidity,
    idle0: p.idle1,
    idle1: p.idle0,
  });
  const mirrored: PricePath = {
    ...path,
    startPrice: 1 / path.startPrice,
    points: path.points.map((q) => ({ ...q, price: 1 / q.price })),
  };
  const turned = compare(
    mirror(moved),
    mirror(held),
    10_000,
    mirrored,
    { feeRate: 0.003, quote: "token0" },
    mirror(moved),
  );
  assert.ok(asIs.difference > 0 && asIs.actual.feesUsd > 0, "the case is not trivial");
  for (const [a, b] of [
    [asIs.difference, turned.difference],
    [asIs.actual.totalUsd, turned.actual.totalUsd],
    [asIs.other.totalUsd, turned.other.totalUsd],
    [asIs.actual.feesUsd, turned.actual.feesUsd],
    [asIs.actual.inRangeShare, turned.actual.inRangeShare],
  ] as const) {
    assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)), `${a} vs ${b}`);
  }
});

// ------------------------------------------------------------------------------------------------------------ ladder

test("the ladder: 4 of the last 5 since the last change raise one step to the ceiling; a loss over 1% drops one", () => {
  const r = (vsHold: number, i: number) => ({ meetingId: `m${i}`, vsHold });
  const wins = [0.01, 0.01, -0.002, 0.01, 0.01].map(r);
  const latest = wins.at(-1) as { meetingId: string; vsHold: number };
  assert.deepEqual(
    (({ kind, from, to }) => ({ kind, from, to }))(
      ladderStep({ tier: 1, ceiling: 2, latest, window: wins }) as { kind: string; from: number; to: number },
    ),
    { kind: "up", from: 1, to: 2 },
  );
  assert.equal(ladderStep({ tier: 2, ceiling: 2, latest, window: wins }).kind, "stay");
  assert.equal(ladderStep({ tier: 1, ceiling: 3, latest, window: wins.slice(1) }).kind, "stay");
  const threeOfFive = [0.01, -0.002, -0.002, 0.01, 0.01].map(r);
  assert.equal(ladderStep({ tier: 1, ceiling: 3, latest, window: threeOfFive }).kind, "stay");
  const loss = r(-0.0101, 9);
  const down = ladderStep({ tier: 2, ceiling: 3, latest: loss, window: [...wins, loss] });
  assert.equal(down.kind, "down");
  assert.ok(down.kind === "down" && down.to === 1 && down.meetings[0] === "m9");
  assert.equal(ladderStep({ tier: 2, ceiling: 3, latest: r(-0.01, 9), window: [] }).kind, "stay");
  assert.equal(ladderStep({ tier: 0, ceiling: 3, latest: loss, window: [] }).kind, "stay");
});

// ------------------------------------------------------------------------------------------------------------ scorer

test("a hold is recorded and never scored; a move waits for its scoring time, then is scored against holding", async () => {
  const h = await harness(1, 3);
  const hold = await meeting(spike);
  const holdRecord = await h.scorer.observe(hold, null);
  assert.equal(holdRecord.status, "hold");
  h.clock.now += 2 * HORIZON;
  await h.scorer.tick();
  assert.equal(holdRecord.status, "hold");
  assert.equal(holdRecord.vsHold, null);
  assert.deepEqual(holdRecord.agents, []);

  const m = copy(h.base, "early");
  const at = h.clock.now;
  const txHash = h.chain.move(h.vault, m.decision.from, m.decision.to as TickRange, at);
  h.history.paths.set(at, UP);
  const record = await h.scorer.observe(m, null);
  assert.equal(record.status, "waiting");
  await h.scorer.tick();
  assert.equal(record.status, "waiting", "no transaction yet");
  h.executions.set("early", { status: "confirmed", txHash });
  await h.scorer.tick();
  assert.equal(record.status, "pending");
  assert.equal(record.dueAt, new Date(at + HORIZON).toISOString());
  h.clock.now = at + HORIZON - 1;
  await h.scorer.tick();
  assert.equal(record.status, "pending", "not before its time");
  h.clock.now = at + HORIZON;
  await h.scorer.tick();
  assert.equal(record.status, "scored");
  assert.ok((record.vsHold ?? 0) > 0, `the move rode the rise the old range missed: ${record.vsHold}`);
  assert.ok(record.numbers && record.numbers.movedUsd > record.numbers.heldUsd);
  assert.deepEqual(
    (await h.scorer.recent("unichain-sepolia", h.vault, 5)).map((r) => r.meetingId),
    ["early"],
    "holds are not in the track record",
  );
});

test("the end price is the base token's price in the quote token, whichever pool currency the base is", async () => {
  const h = await harness(3, 3);
  const end = UP.at(-1) as number;
  // Base currency0: the pool price (token1 per token0) is already quote per base.
  assert.equal((await h.scoredMove(UP)).numbers?.endPrice, end);
  // Base currency1, as in the Hedera demo pool: the pool price is base per quote, so the scorer turns it around.
  h.chain.quote = "token0";
  assert.equal((await h.scoredMove(UP)).numbers?.endPrice, 1 / end);
});

test("Kit, Lumen and Nyx results go to one ERC-8004 identity, told apart by agent, with the decision's HCS record", async () => {
  const h = await harness(3, 3);
  const record = await h.scoredMove(UP);
  assert.equal(record.status, "scored");
  const given = h.reputation.given;
  assert.deepEqual(
    given.map((g) => g.agent),
    ["kit", "lumen", "nyx"],
  );
  const evidence = parseHcsRef(record.hcsRef);
  assert.ok(evidence);
  for (const g of given) {
    assert.equal(g.agentId, "7");
    assert.equal(g.decimals, 6);
    assert.equal(g.vault, h.vault);
    assert.deepEqual(g.record, evidence);
    assert.equal(g.snapshotHash, record.snapshotHash);
  }
  const kit = given.find((g) => g.agent === "kit");
  assert.equal(kit?.value, BigInt(Math.round((record.vsHold ?? 0) * 1e6)));
  // Nyx passed this move: its result follows the vault's.
  assert.equal(given.find((g) => g.agent === "nyx")?.value, kit?.value);
  const lumen = Number(given.find((g) => g.agent === "lumen")?.value) / 1e6;
  assert.ok(lumen > 0 && lumen <= 1, `Lumen's in-range accuracy ${lumen}`);
  assert.ok(record.agents.every((a) => a.feedback !== null && a.feedbackError === null));
});

test("4 of the last 5 moves beating holding raise the tier one step at a time, never above the ceiling", async () => {
  const h = await harness(1, 2);
  for (const prices of [UP, UP, FLAT, UP]) await h.scoredMove(prices);
  assert.equal(h.chain.v(h.vault).tier, 1, "four scored moves are not five");
  const fifth = await h.scoredMove(UP);
  assert.equal(h.chain.v(h.vault).tier, 2);
  assert.equal(h.chain.v(h.vault).source, "score");
  assert.equal(fifth.tierChange?.by, "scorer");
  assert.deepEqual(fifth.tierChange?.meetings, ["move-1", "move-2", "move-3", "move-4", "move-5"]);
  assert.match(h.notices.at(-1) ?? "", /Tier 1 -> Tier 2/);

  // The count starts again after a change, and Tier 2 is the ceiling.
  for (let i = 0; i < 6; i++) await h.scoredMove(UP);
  assert.equal(h.chain.v(h.vault).tier, 2);
  assert.equal(h.chain.writes.length, 1, "nothing is sent at the ceiling");
  const view = h.scorer.vault("unichain-sepolia", h.vault);
  assert.equal(view.progress.scored, 6);
  assert.equal(view.progress.winsOfLast5, 5);

  const [change] = await tierEntries(h.reader);
  assert.ok(change);
  assert.equal(change.by, "scorer");
  assert.equal(change.from, 1);
  assert.equal(change.to, 2);
  assert.ok(change.txHash);
  assert.match(change.reason, /4 of the last 5|5 of the last 5/);
});

test("one move more than 1% worse than holding drops the tier one step at once and tells the owner", async () => {
  const h = await harness(3, 3);
  await h.scoredMove(UP);
  const loss = await h.scoredMove(DOWN);
  assert.ok((loss.vsHold ?? 0) < -0.01, `the higher range lost more on the fall: ${loss.vsHold}`);
  assert.equal(h.chain.v(h.vault).tier, 2);
  assert.equal(loss.tierChange?.from, 3);
  assert.equal(loss.tierChange?.to, 2);
  assert.deepEqual(loss.tierChange?.meetings, ["move-2"]);
  assert.match(h.notices.at(-1) ?? "", /worse than holding, more than 1%.*Tier 3 -> Tier 2/);
  // A small loss (the move's own cost on a flat market) does not.
  const small = await h.scoredMove(FLAT);
  assert.ok((small.vsHold ?? 0) < 0 && (small.vsHold ?? 0) > -0.01);
  assert.equal(h.chain.v(h.vault).tier, 2);
  const entries = await tierEntries(h.reader);
  assert.deepEqual(
    entries.map((c) => [c.by, c.from, c.to]),
    [["scorer", 3, 2]],
  );
});

test("the owner lowers in chat (logged as the owner, never with their words) and raises with their signature", async () => {
  const h = await harness(3, 3);
  const secret = "please lower it, my bank pin is 1234";
  await h.scorer.lowerTier("unichain-sepolia", h.vault, 1, secret);
  assert.equal(h.chain.v(h.vault).tier, 1);
  assert.equal(h.chain.v(h.vault).source, "owner-request");
  await assert.rejects(h.scorer.lowerTier("unichain-sepolia", h.vault, 2, secret), /not below/);

  await assert.rejects(h.scorer.raiseTransaction("unichain-sepolia", h.vault, 1), /not above/);
  const raise = await h.scorer.raiseTransaction("unichain-sepolia", h.vault, 3);
  assert.equal(raise.from, OWNER);
  assert.equal(raise.to, h.vault);
  const sent = h.chain.ownerSetTier(h.vault, 3);
  const change = await h.scorer.ownerTierChange("unichain-sepolia", h.vault, sent);
  assert.equal(change?.kind, "owner-signature");
  assert.equal(await h.scorer.ownerTierChange("unichain-sepolia", h.vault, sent), change, "idempotent");

  const entries = await tierEntries(h.reader);
  assert.deepEqual(
    entries.map((c) => [c.by, c.from, c.to, c.txHash !== null]),
    [
      ["owner", 3, 1, true],
      ["owner", 1, 3, true],
    ],
  );
  assert.equal(entries[1]?.txHash, sent);
  assert.ok(!JSON.stringify(entries).includes("1234"), "the chat text never reaches the public log");
  assert.ok(!h.chain.writes.some((w) => w.fn === "setTierByScore"), "raising is the owner's own transaction");
});

test("a reported owner transaction the scorer already knows past is refused (a replay); a found change gets its hash", async () => {
  const h = await harness(1, 3);
  // Two owner changes before the scorer ever looked at the vault.
  const oldUp = h.chain.ownerSetTier(h.vault, 2);
  const oldDown = h.chain.ownerSetTier(h.vault, 1);
  await assert.rejects(h.scorer.ownerTierChange("unichain-sepolia", h.vault, oldUp), /had not read/);

  // The signature card asks for the raise transaction: the scorer reads the tier, then the owner sends it.
  await h.scorer.raiseTransaction("unichain-sepolia", h.vault, 2);
  await assert.rejects(h.scorer.ownerTierChange("unichain-sepolia", h.vault, oldUp), /not newer/);
  const up = h.chain.ownerSetTier(h.vault, 2);
  assert.equal((await h.scorer.ownerTierChange("unichain-sepolia", h.vault, up))?.txHash, up);

  // The owner lowers from their wallet; a score finds it first, and the owner's app reports it after.
  const down = h.chain.ownerSetTier(h.vault, 1);
  await h.scoredMove(FLAT);
  const found = await h.scorer.ownerTierChange("unichain-sepolia", h.vault, down);
  assert.equal(found?.kind, "owner-chain");
  assert.equal(found?.txHash, down);
  // The same step (2 -> 1) from before the scorer looked does not take that place.
  await assert.rejects(h.scorer.ownerTierChange("unichain-sepolia", h.vault, oldDown), /not newer/);

  const view = h.scorer.vault("unichain-sepolia", h.vault);
  assert.deepEqual(
    view.changes.map((c) => [c.kind, c.from, c.to, c.txHash]),
    [
      ["owner-chain", 2, 1, down],
      ["owner-signature", 1, 2, up],
    ],
  );
  assert.equal(view.tier, 1);
  const entries = await tierEntries(h.reader);
  assert.deepEqual(
    entries.map((c) => [c.by, c.from, c.to]),
    [
      ["owner", 1, 2],
      ["owner", 2, 1],
    ],
    "replays write nothing to the log",
  );
});

test("a tier the owner changed from their wallet without telling is found at the next score; the count restarts", async () => {
  const h = await harness(1, 3);
  for (const prices of [UP, UP, UP, UP]) await h.scoredMove(prices);
  h.chain.ownerSetTier(h.vault, 0);
  await h.scoredMove(UP);
  assert.equal(h.chain.v(h.vault).tier, 0, "the owner's change starts the count again");
  const entries = await tierEntries(h.reader);
  assert.deepEqual(
    entries.map((c) => [c.by, c.from, c.to]),
    [["owner", 1, 0]],
  );
});

test("a step decided from a tier the owner just changed is not sent; the owner's change stands", async () => {
  const h = await harness(2, 3);
  await h.scoredMove(UP);
  // The owner raises after the loss but before its step: the scorer's read finds it, and the step is dropped.
  h.chain.ownerSetTier(h.vault, 3);
  await h.scoredMove(DOWN);
  assert.equal(h.chain.v(h.vault).tier, 3);
  assert.deepEqual(h.chain.writes, [], "nothing sent");
  // The owner's change lands right after the scorer's read: the check before sending refuses (TierMoved).
  const f = await harness(2, 3);
  await f.scoredMove(UP);
  f.chain.afterRead = () => f.chain.ownerSetTier(f.vault, 3);
  await f.scoredMove(DOWN);
  assert.equal(f.chain.v(f.vault).tier, 3);
  assert.deepEqual(f.chain.writes, [], "refused before sending");
  assert.deepEqual(
    f.scorer.vault("unichain-sepolia", f.vault).changes.map((c) => [c.by, c.from, c.to]),
    [["owner", 2, 3]],
  );

  // The owner lowers between the scorer's check and its transaction: the step down from 2 became a step up from 0, and
  // the scorer puts the owner's Tier 0 back.
  const g = await harness(2, 3);
  await g.scoredMove(UP);
  g.chain.beforeWrite = () => {
    g.chain.v(g.vault).tier = 0;
    g.chain.v(g.vault).source = "owner";
  };
  await g.scoredMove(DOWN);
  assert.equal(g.chain.v(g.vault).tier, 0);
  assert.deepEqual(
    g.chain.writes.map((w) => [w.from, w.to]),
    [
      [0, 1],
      [1, 0],
    ],
  );
});

test("a tier write that failed is tried again at the next tick", async () => {
  const h = await harness(3, 3);
  h.chain.fails.push(new Error("RPC timeout"));
  const loss = await h.scoredMove(DOWN);
  assert.equal(h.chain.v(h.vault).tier, 3);
  assert.match(loss.detail ?? "", /not written yet/);
  await h.scorer.tick();
  assert.equal(h.chain.v(h.vault).tier, 2);
  await h.scorer.tick();
  assert.equal(h.chain.v(h.vault).tier, 2, "once");
});

test("a drop still owed when a later move is scored is not lost: owed steps go in score order", async () => {
  const h = await harness(3, 3);
  await h.scoredMove(UP);
  // The drop after the loss fails, and fails again at every try while the next move (a win) is being scored.
  h.chain.fails.push(...[1, 2, 3, 4].map(() => new Error("RPC timeout")));
  const loss = await h.scoredMove(DOWN);
  const win = await h.scoredMove(UP);
  assert.equal(win.status, "scored");
  assert.equal(h.chain.v(h.vault).tier, 3, "not written yet");
  assert.match(loss.detail ?? "", /not written yet/);
  await h.scorer.tick();
  assert.equal(h.chain.v(h.vault).tier, 2, "the loss's drop, after all");
  assert.equal(loss.tierChange?.to, 2);
  assert.deepEqual(loss.tierChange?.meetings, [loss.meetingId]);
  assert.match(h.notices.at(-1) ?? "", /worse than holding, more than 1%.*Tier 3 -> Tier 2/);
  await h.scorer.tick();
  assert.deepEqual(
    (await tierEntries(h.reader)).map((c) => [c.by, c.from, c.to]),
    [["scorer", 3, 2]],
    "once, and the win (moved before the drop) does not count toward a step back up",
  );
});

test("a step whose send failed but that landed is logged at the next read as that step, with its notice", async () => {
  const h = await harness(3, 3);
  await h.scoredMove(UP);
  h.chain.landThenFail = new Error("receipt not seen in time");
  const loss = await h.scoredMove(DOWN);
  assert.equal(h.chain.v(h.vault).tier, 2, "landed");
  assert.equal(h.scorer.vault("unichain-sepolia", h.vault).tier, 3, "the scorer does not know yet");
  await h.scorer.tick();
  const view = h.scorer.vault("unichain-sepolia", h.vault);
  assert.equal(view.tier, 2);
  assert.deepEqual(
    view.changes.map((c) => [c.by, c.kind, c.from, c.to, c.meetings]),
    [["scorer", "score", 3, 2, [loss.meetingId]]],
  );
  assert.equal(loss.tierChange?.to, 2);
  assert.equal(loss.detail, null);
  assert.match(h.notices.at(-1) ?? "", /worse than holding, more than 1%.*Tier 3 -> Tier 2/);
  assert.equal(h.chain.writes.length, 1, "not sent twice");
  assert.deepEqual(
    (await tierEntries(h.reader)).map((c) => [c.by, c.from, c.to]),
    [["scorer", 3, 2]],
  );
});

test("a vault whose tier could not be read keeps no ladder, so an old owner transaction is still refused", async () => {
  const h = await harness(1, 3);
  const old = h.chain.ownerSetTier(h.vault, 2);
  h.chain.failRead = new Error("RPC down");
  await assert.rejects(h.scorer.raiseTransaction("unichain-sepolia", h.vault, 3), /RPC down/);
  assert.equal(h.scorer.status().vaults, 0, "nothing kept from the failed read");
  await assert.rejects(h.scorer.ownerTierChange("unichain-sepolia", h.vault, old), /had not read/);
  assert.deepEqual(await tierEntries(h.reader), []);
});

test("the price path starts after the move's own block, whatever the log times say", async () => {
  const h = await harness(1, 3);
  await h.scoredMove(UP);
  const moved = [...h.chain.moves.values()].at(-1);
  assert.equal(h.history.afterBlocks.at(-1), moved?.after.block);
  assert.ok((moved?.after.block ?? 0n) > 0n);
});

test("Nyx's objection to a hold is scored against the move it opposed; the hold itself is not", async () => {
  const h = await harness(3, 3);
  const hold = await meeting(cooldown);
  assert.equal(hold.decision.action, "hold");
  assert.equal(hold.nyx.verdict, "oppose");
  const original = originalProposal(hold);
  assert.ok(original);
  h.chain.v(hold.decision.vault).position = vaultPosition(hold.decision.from, VALUE, P0, h.clock.now);
  h.history.paths.set(h.clock.now, DOWN);
  const { ref } = await h.log.logDecision(hold);
  const record = await h.scorer.observe(hold, ref);
  h.clock.now += HORIZON;
  await h.scorer.tick();
  assert.equal(record.status, "hold");
  assert.equal(record.vsHold, null);
  assert.deepEqual(
    record.agents.map((a) => a.agent),
    ["nyx"],
  );
  assert.ok((record.agents[0]?.value ?? 0) > 0, "holding beat the higher range on the fall");
  assert.equal(h.reputation.given.length, 1);
  assert.equal(h.chain.writes.length, 0, "a hold never moves the tier");
});

test("Nyx's objection to a move is scored against the move it opposed: made anyway, or made smaller", async () => {
  const h = await harness(1, 3);
  const original = originalProposal(h.base);
  assert.ok(original && original.id === h.base.decision.candidate, "the trend meeting moves to its best candidate");
  const value = (r: { agents: { agent: string; value: number }[] }, agent: string) =>
    r.agents.find((a) => a.agent === agent)?.value ?? Number.NaN;

  // Nyx objected and the council made the move anyway (the owner signed it): Nyx's result is holding against it.
  const anyway = await h.scoredMove(UP, {
    edit: (m) => {
      m.nyx.verdict = "oppose";
    },
  });
  assert.equal(anyway.status, "scored");
  assert.ok(value(anyway, "kit") > 0);
  assert.equal(value(anyway, "nyx"), -value(anyway, "kit"));

  // Nyx objected and the council moved half as far: the move made against the one Nyx opposed, on the same prices.
  const from = h.base.decision.from;
  const shift = (original.range.tickLower - from.tickLower) / 2;
  const half = { tickLower: from.tickLower + shift, tickUpper: from.tickUpper + shift };
  // The trend meeting scores no reference candidate: it stands in for the smaller move, below its threshold.
  assert.ok(!h.base.candidates.some((c) => c.id === "reference"));
  const smaller = (m: MeetingRecord) => {
    m.nyx.verdict = "oppose";
    const gainOverHold = { ...original.gainOverHold, value: 0 };
    m.candidates.push({ ...structuredClone(original), id: "reference", range: half, gainOverHold });
    m.decision = { ...m.decision, candidate: "reference", to: half };
  };
  const up = await h.scoredMove(UP, { edit: smaller });
  const down = await h.scoredMove(DOWN, { edit: smaller });
  for (const r of [up, down]) {
    assert.equal(r.status, "scored");
    assert.match(r.agents.find((a) => a.agent === "nyx")?.basis ?? "", new RegExp(`^opposed ${original.id}:`));
    assert.notEqual(value(r, "nyx"), value(r, "kit"), "not the vault's result against holding");
  }
  // The opposed range sat higher: it would have done better on the rise and worse on the fall.
  assert.ok(value(up, "nyx") < 0, `on the rise ${value(up, "nyx")}`);
  assert.ok(value(down, "nyx") > 0, `on the fall ${value(down, "nyx")}`);
  for (const r of [anyway, up, down]) assert.ok(r.agents.find((a) => a.agent === "nyx")?.feedback, "sent to ERC-8004");
});

test("a move that never executed is not scored; a window without prices waits, then a pruned one is unscorable", async () => {
  const h = await harness(1, 3);
  const failed = copy(h.base, "refused");
  h.executions.set("refused", { status: "failed", detail: "the owner's signature request ended expired" });
  const r1 = await h.scorer.observe(failed, null);
  await h.scorer.tick();
  assert.equal(r1.status, "not-executed");

  const m = copy(h.base, "late");
  const at = h.clock.now;
  h.executions.set("late", {
    status: "confirmed",
    txHash: h.chain.move(h.vault, m.decision.from, m.decision.to as TickRange, at),
  });
  h.history.readThrough = at + HORIZON - 1;
  const r2 = await h.scorer.observe(m, null);
  h.clock.now = at + HORIZON;
  await h.scorer.tick();
  assert.equal(r2.status, "pending");
  assert.match(r2.detail ?? "", /waiting for prices/);
  h.history.readThrough = Number.POSITIVE_INFINITY;
  h.history.coveredFrom = at + 1;
  await h.scorer.tick();
  assert.equal(r2.status, "unscorable");
  assert.equal(h.chain.writes.length, 0);
});

test("a transaction that is not the decision's move is not scored as it", async () => {
  const h = await harness(1, 3);
  const m = copy(h.base, "mismatch");
  const other: TickRange = { tickLower: -180000, tickUpper: -179000 };
  h.executions.set("mismatch", {
    status: "confirmed",
    txHash: h.chain.move(h.vault, m.decision.from, other, h.clock.now),
  });
  const record = await h.scorer.observe(m, null);
  await h.scorer.tick();
  assert.equal(record.status, "unscorable");
});

test("the executor's records say what became of a move: the agent's own, or the one the owner signed", async () => {
  const exec = (over: Partial<ExecutionRecord>) => over as ExecutionRecord;
  const sig = (over: Partial<SignatureRequestRecord>) => ({ kind: "move", ...over }) as SignatureRequestRecord;
  const lookup = (executions: ExecutionRecord[], signatures: SignatureRequestRecord[] = []) =>
    executorExecutions({ executions: () => executions, signatureRequests: () => signatures }).move(
      "unichain-sepolia",
      VAULT,
      "m1",
    );
  const tx = hash(9);
  assert.deepEqual(await lookup([exec({ meetingId: "m1", status: "confirmed", txHash: tx })]), {
    status: "confirmed",
    txHash: tx,
  });
  assert.equal((await lookup([exec({ meetingId: "m1", status: "sent", txHash: tx })])).status, "pending");
  assert.equal((await lookup([exec({ meetingId: "m1", status: "reverted", txHash: tx })])).status, "failed");
  const overLimit = exec({ meetingId: "m1", status: "refused", refusal: "limit" });
  assert.equal((await lookup([overLimit])).status, "pending");
  assert.deepEqual(await lookup([overLimit], [sig({ meetingId: "m1", status: "confirmed", txHash: tx })]), {
    status: "confirmed",
    txHash: tx,
  });
  assert.equal((await lookup([overLimit], [sig({ meetingId: "m1", status: "expired" })])).status, "failed");
  assert.equal(
    (await lookup([exec({ meetingId: "m1", status: "refused", refusal: "expired", detail: "late" })])).status,
    "failed",
  );
  assert.equal((await lookup([])).status, "pending");
});

// ------------------------------------------------------------------------------------------------------------ restart

/** A vault view as a restart must keep it: everything but the words and USD breakdown that are not on record. */
function ledger(view: VaultView) {
  const six = (x: number | null) => (x === null ? null : Math.round(x * 1e6) / 1e6);
  return {
    tier: view.tier,
    ceiling: view.ceiling,
    progress: view.progress,
    decisions: view.decisions.map((d) => ({
      meetingId: d.meetingId,
      hcsRef: d.hcsRef,
      action: d.action,
      decidedAt: d.decidedAt,
      status: d.status,
      txHash: d.txHash,
      movedAt: d.movedAt,
      scoredAt: d.status === "scored" || d.agents.length > 0 ? d.scoredAt : null,
      vsHold: six(d.vsHold),
      agents: d.agents.map((a) => ({ agent: a.agent, value: six(a.value), entry: a.feedback?.txHash ?? null })),
      tierChange: d.tierChange && { from: d.tierChange.from, to: d.tierChange.to, hcsRef: d.tierChange.hcsRef },
    })),
    changes: view.changes.map(({ hcsError: _, ...c }) => c),
  };
}

/** One of the trend scenario's moves with its own decision time and snapshot, as separate meetings have. */
const ownMeeting = (h: { clock: { now: number } }) => (m: MeetingRecord) => {
  m.decision.decidedAt = new Date(h.clock.now).toISOString();
  m.decision.snapshotHash = hash(0x5000 + h.clock.now);
  m.snapshotHash = m.decision.snapshotHash;
};

test("after a restart the ledger comes back from the topic and the chain: scores, holds, tier changes, the count", async () => {
  const h = await harness(1, 2);
  const edit = ownMeeting(h);
  // Five scored moves raise the tier to 2; a loss over 1% drops it back; one more win starts the count again.
  for (const prices of [UP, UP, FLAT, UP, UP, DOWN, UP]) await h.scoredMove(prices, { edit });
  assert.deepEqual(
    h.scorer.vault("unichain-sepolia", h.vault).changes.map((c) => [c.from, c.to]),
    [
      [2, 1],
      [1, 2],
    ],
  );
  // A hold Nyx opposed (its objection scored), a plain hold, and a move that never executed.
  const opposed = await meeting(cooldown);
  h.chain.v(h.vault).position = vaultPosition(opposed.decision.from, VALUE, P0, h.clock.now);
  h.history.paths.set(h.clock.now, DOWN);
  await h.scorer.observe(opposed, (await h.log.logDecision(opposed)).ref);
  h.clock.now += HORIZON;
  await h.scorer.tick();
  // A plain hold as the log wrote holds before hold summaries: the full meeting record.
  const plain = await meeting(spike);
  plain.id = "plain-hold";
  plain.decision.meetingId = "plain-hold";
  edit(plain);
  await h.scorer.observe(plain, (await h.log.write(decisionEntry(plain))).ref);
  const never = copy(h.base, "never");
  edit(never);
  await h.scorer.observe(never, (await h.log.logDecision(never)).ref);
  h.clock.now += 46 * 60_000;
  await h.scorer.tick();
  h.clock.now += HORIZON;

  const before = h.scorer.vault("unichain-sepolia", h.vault);
  assert.deepEqual(
    before.decisions.map((d) => d.status).sort(),
    ["hold", "hold", "not-executed", ...Array(7).fill("scored")].sort(),
  );
  assert.equal(before.progress.scored, 1);

  await h.reader.poll();
  const sent = new Map<string, MoveExecution>();
  const after = h.restart({ move: async (_c, _v, id) => sent.get(id) ?? { status: "pending" } });
  assert.equal(after.vault("unichain-sepolia", h.vault).decisions.length, 0, "a new process starts empty");
  const summary = await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  assert.deepEqual(
    { decisions: summary.decisions, scored: summary.scored, waiting: summary.waiting, changes: summary.changes },
    { decisions: 10, scored: 7, waiting: 0, changes: 2 },
  );
  const restored = after.vault("unichain-sepolia", h.vault);
  assert.deepEqual(ledger(restored), ledger(before));
  // Not on record, so not made up: the USD breakdown, and the words are marked as rebuilt.
  for (const d of restored.decisions) {
    assert.equal(d.numbers, null);
    for (const a of d.agents) assert.ok(a.basis.includes(RESTORED), a.basis);
  }
  const track = async (s: Scorer) =>
    (await s.recent("unichain-sepolia", h.vault, 5)).map((r) => [r.meetingId, Math.round(r.vsHold * 1e6)]);
  assert.deepEqual(
    await track(after),
    await track(h.scorer),
    "Nyx's track record reads the same (to the 6 decimals on chain)",
  );

  // Restoring again changes nothing, and nothing was written: no score, no tier step, no HCS entry.
  const given = h.given().length;
  const writes = h.chain.writes.length;
  assert.equal(
    (await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault))).decisions,
    0,
  );
  await after.tick();
  assert.deepEqual(ledger(after.vault("unichain-sepolia", h.vault)), ledger(before));
  assert.equal(h.given().length, given);
  assert.equal(h.chain.writes.length, writes);
  await h.reader.poll();
  assert.equal(h.reader.vault("unichain-sepolia", h.vault).tierChanges.length, 2);

  // The count goes on where it was: the win after the drop and four more make five of five, and the tier rises then,
  // not before (counted from zero it would rise at the fourth; counted from the first move, at the first).
  for (let i = 0; i < 4; i++) {
    assert.equal(h.chain.v(h.vault).tier, 1, `not yet at the new move ${i}`);
    const m = copy(h.base, `after-${i}`);
    edit(m);
    const at = h.clock.now;
    const txHash = h.chain.move(h.vault, m.decision.from, m.decision.to as TickRange, at);
    h.history.paths.set(at, UP);
    sent.set(m.decision.meetingId, { status: "confirmed", txHash });
    await after.observe(m, (await h.log.logDecision(m)).ref);
    await after.tick();
    h.clock.now += HORIZON;
    await after.tick();
    h.clock.now += 60_000;
  }
  assert.equal(h.chain.v(h.vault).tier, 2);
  assert.deepEqual(after.vault("unichain-sepolia", h.vault).changes[0]?.meetings, [
    "move-7",
    "after-0",
    "after-1",
    "after-2",
    "after-3",
  ]);
});

test("a move inside its scoring time when the server restarts is found on chain and scored when due, once", async () => {
  const h = await harness(1, 3);
  const edit = ownMeeting(h);
  await h.scoredMove(UP, { edit });
  const m = copy(h.base, "in-flight");
  edit(m);
  const at = h.clock.now;
  const txHash = h.chain.move(h.vault, m.decision.from, m.decision.to as TickRange, at);
  h.history.paths.set(at, UP);
  h.executions.set("in-flight", { status: "confirmed", txHash });
  await h.scorer.observe(m, (await h.log.logDecision(m)).ref);
  await h.scorer.tick();
  // And one whose move never came: the executor that refused it restarted too.
  const lost = copy(h.base, "lost");
  edit(lost);
  const to = lost.decision.to as TickRange;
  lost.decision.to = { tickLower: to.tickLower + 60, tickUpper: to.tickUpper + 60 };
  await h.scorer.observe(lost, (await h.log.logDecision(lost)).ref);
  h.clock.now = at + HORIZON / 2;

  await h.reader.poll();
  const after = h.restart();
  const summary = await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  assert.deepEqual([summary.scored, summary.waiting], [1, 2]);
  await after.tick();
  const find = (id: string) => after.vault("unichain-sepolia", h.vault).decisions.find((d) => d.meetingId === id);
  assert.equal(find("in-flight")?.status, "pending", "its transaction was found among the vault's moves");
  assert.equal(find("in-flight")?.txHash, txHash);
  assert.equal(find("in-flight")?.dueAt, new Date(at + HORIZON).toISOString());
  assert.equal(find("lost")?.status, "waiting");

  h.clock.now = at + HORIZON;
  await after.tick();
  assert.equal(find("in-flight")?.status, "scored");
  assert.ok((find("in-flight")?.vsHold ?? 0) > 0);
  const evidence = parseHcsRef(find("in-flight")?.hcsRef ?? null)?.sequenceNumber;
  assert.equal(
    h.given().filter((g) => g.record.sequenceNumber === evidence).length,
    3,
    "Kit, Lumen and Nyx, written once by either process",
  );
  h.clock.now = Date.parse(lost.decision.decidedAt) + 46 * 60_000;
  await after.tick();
  assert.equal(find("lost")?.status, "not-executed");
});

test("a move belongs to the latest decision with its ranges: an earlier one that never ran does not take it", async () => {
  const h = await harness(2, 3);
  const edit = ownMeeting(h);
  // X never ran (the owner never signed, say); Y decided the same move 5 minutes later, ran, and lost over 1%.
  const x = copy(h.base, "x");
  edit(x);
  await h.scorer.observe(x, (await h.log.logDecision(x)).ref);
  h.clock.now += 5 * 60_000;
  const y = copy(h.base, "y");
  edit(y);
  const at = h.clock.now;
  const txHash = h.chain.move(h.vault, y.decision.from, y.decision.to as TickRange, at);
  h.history.paths.set(at, DOWN);
  h.executions.set("y", { status: "confirmed", txHash });
  await h.scorer.observe(y, (await h.log.logDecision(y)).ref);
  await h.scorer.tick();
  h.clock.now += HORIZON;
  await h.scorer.tick();
  h.clock.now += 60_000;
  assert.equal(h.chain.v(h.vault).tier, 1);
  const before = h.scorer.vault("unichain-sepolia", h.vault);
  const writes = h.chain.writes.length;
  const given = h.given().length;

  await h.reader.poll();
  const after = h.restart();
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  await after.tick();
  assert.deepEqual(ledger(after.vault("unichain-sepolia", h.vault)), ledger(before));
  const find = (id: string) => after.vault("unichain-sepolia", h.vault).decisions.find((d) => d.meetingId === id);
  assert.equal(find("y")?.status, "scored");
  assert.equal(find("y")?.txHash, txHash);
  assert.equal(find("x")?.status, "waiting", "still within the wait for its own transaction");
  assert.equal(find("x")?.txHash, null);
  h.clock.now = Date.parse(x.decision.decidedAt) + 46 * 60_000;
  await after.tick();
  assert.equal(find("x")?.status, "not-executed");
  assert.equal(h.chain.v(h.vault).tier, 1, "the loss dropped the tier once");
  assert.equal(h.chain.writes.length, writes);
  assert.equal(h.given().length, given);
});

test("a move already due with no score on record is not scored again, so its tier step is not taken twice", async () => {
  const h = await harness(2, 3);
  await h.scoredMove(DOWN, { edit: ownMeeting(h) });
  assert.equal(h.chain.v(h.vault).tier, 1);
  const writes = h.chain.writes.length;
  const given = h.given().length;

  // As with reputation off: the score and its step happened, but no result of it is on the chain.
  await h.reader.poll();
  const after = h.restart(undefined, { noResults: true });
  const summary = await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  assert.deepEqual([summary.scored, summary.waiting], [0, 0]);
  await after.tick();
  h.clock.now += HORIZON;
  await after.tick();
  const d = after.vault("unichain-sepolia", h.vault).decisions.find((r) => r.meetingId === "move-1");
  assert.equal(d?.status, "unscorable");
  assert.match(d?.detail ?? "", /not scored again/);
  assert.ok(d?.txHash);
  assert.deepEqual([d?.tierChange?.from, d?.tierChange?.to], [2, 1], "the step it made is still shown with it");
  assert.equal(h.chain.v(h.vault).tier, 1);
  assert.equal(h.chain.writes.length, writes);
  assert.equal(h.given().length, given);
});

test("a decision put back as waiting does not take the move of a decision made after the restart", async () => {
  const h = await harness(2, 3);
  const edit = ownMeeting(h);
  const x = copy(h.base, "x");
  edit(x);
  await h.scorer.observe(x, (await h.log.logDecision(x)).ref);
  h.clock.now += 60_000;
  await h.reader.poll();
  const sent = new Map<string, MoveExecution>();
  const after = h.restart({ move: async (_c, _v, id) => sent.get(id) ?? { status: "pending" } });
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));

  // After the restart, Y decides the same move and runs it.
  h.clock.now += 5 * 60_000;
  const y = copy(h.base, "y");
  edit(y);
  const at = h.clock.now;
  const txHash = h.chain.move(h.vault, y.decision.from, y.decision.to as TickRange, at);
  h.history.paths.set(at, DOWN);
  sent.set("y", { status: "confirmed", txHash });
  const yRef = (await h.log.logDecision(y)).ref;
  await after.observe(y, yRef);
  await after.tick();
  h.clock.now += HORIZON;
  await after.tick();
  const find = (id: string) => after.vault("unichain-sepolia", h.vault).decisions.find((d) => d.meetingId === id);
  assert.equal(find("y")?.status, "scored");
  assert.equal(find("y")?.txHash, txHash);
  assert.equal(find("x")?.txHash, null);
  h.clock.now = Date.parse(x.decision.decidedAt) + 46 * 60_000;
  await after.tick();
  assert.equal(find("x")?.status, "not-executed");
  assert.equal(h.chain.v(h.vault).tier, 1);
  assert.equal(h.chain.writes.length, 1, "one step, for Y's loss");
  const seq = parseHcsRef(find("y")?.hcsRef ?? null)?.sequenceNumber;
  assert.equal(h.given().filter((g) => g.record.sequenceNumber === seq).length, 3);
});

test("a tier the owner changed while the server was down is found at restore and logged as the owner's", async () => {
  const h = await harness(1, 2);
  for (const prices of [UP, UP, UP, UP, UP]) await h.scoredMove(prices, { edit: ownMeeting(h) });
  assert.equal(h.chain.v(h.vault).tier, 2);
  await h.reader.poll();
  h.chain.ownerSetTier(h.vault, 0);

  const after = h.restart();
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  const view = after.vault("unichain-sepolia", h.vault);
  assert.equal(view.tier, 0);
  const steps = [
    ["scorer", 1, 2],
    ["owner", 2, 0],
  ];
  assert.deepEqual(
    view.changes.map((c) => [c.by, c.from, c.to]),
    [...steps].reverse(),
    "newest first",
  );
  assert.deepEqual(
    (await tierEntries(h.reader)).map((c) => [c.by, c.from, c.to]),
    steps,
  );
  assert.equal(view.progress.scored, 0, "the count starts again from the owner's change");
});

for (const ticked of [false, true]) {
  test(`a move found at restore that a decision made after the restart turns out to own is let go, and scored once${
    ticked ? " (already pending)" : ""
  }`, async () => {
    const h = await harness(2, 3);
    const edit = ownMeeting(h);
    // X never ran and is still within its wait when the server restarts.
    const x = copy(h.base, "x");
    edit(x);
    await h.scorer.observe(x, (await h.log.logDecision(x)).ref);
    h.clock.now += 30 * 60_000;
    await h.reader.poll();
    const topic = h.reader.vault("unichain-sepolia", h.vault);
    const sent = new Map<string, MoveExecution>();
    const after = h.restart({ move: async (_c, _v, id) => sent.get(id) ?? { status: "pending" } });
    // Y decides the same move right after the restart; its move lands while the vault is being restored, and Y is
    // observed seconds later (its HCS write), so the restore gives Y's move to X.
    const y = copy(h.base, "y");
    edit(y);
    const at = h.clock.now;
    const txHash = h.chain.move(h.vault, y.decision.from, y.decision.to as TickRange, at);
    h.history.paths.set(at, DOWN);
    sent.set("y", { status: "confirmed", txHash });
    assert.equal((await after.restore("unichain-sepolia", h.vault, topic)).waiting, 1);
    const find = (id: string) => after.vault("unichain-sepolia", h.vault).decisions.find((d) => d.meetingId === id);
    assert.equal(find("x")?.txHash, txHash, "taken at restore: Y was not known yet");
    if (ticked) {
      await after.tick();
      assert.equal(find("x")?.status, "pending");
    }
    await after.observe(y, (await h.log.logDecision(y)).ref);
    await after.tick();
    assert.equal(find("x")?.txHash, null, "let go once Y is known");
    h.clock.now += HORIZON;
    await after.tick();
    assert.equal(find("y")?.status, "scored");
    assert.equal(find("y")?.txHash, txHash);
    assert.equal(find("x")?.status, "waiting");
    assert.deepEqual(h.chain.writes, [{ fn: "setTierByScore", from: 2, to: 1 }], "one step");
    const seq = parseHcsRef(find("y")?.hcsRef ?? null)?.sequenceNumber;
    assert.equal(h.given().length, 3);
    assert.equal(h.given().filter((g) => g.record.sequenceNumber === seq).length, 3);
  });
}

test("a tier not read at restore is not known: an old owner transaction is refused until it is", async () => {
  const h = await harness(2, 3);
  await h.scoredMove(UP, { edit: ownMeeting(h) });
  const old = h.chain.ownerSetTier(h.vault, 0);
  // The first process finds the owner's change at a read (with no hash) and logs it.
  await h.scorer.raiseTransaction("unichain-sepolia", h.vault, 1);
  await h.reader.poll();
  assert.equal(h.reader.vault("unichain-sepolia", h.vault).tierChanges.length, 1);
  const after = h.restart();
  h.chain.failRead = new Error("rpc down");
  await assert.rejects(
    after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault)),
    /rpc down/,
  );
  await assert.rejects(after.ownerTierChange("unichain-sepolia", h.vault, old), /had not read this vault's tier/);
  // Read at the retry: the tier is known, and the change it already logged is not logged again.
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  assert.equal(after.vault("unichain-sepolia", h.vault).tier, 0);
  await h.reader.poll();
  assert.equal(h.reader.vault("unichain-sepolia", h.vault).tierChanges.length, 1);
});

test("a decision's own move is kept: a decision for another move does not end its window, and results pick first", async () => {
  // X moved 90 s after its decision; Z, for another move, was decided 10 s later (within the clock slack).
  const h = await harness(2, 3);
  const edit = ownMeeting(h);
  const x = copy(h.base, "x");
  edit(x);
  await h.scorer.observe(x, (await h.log.logDecision(x)).ref);
  h.clock.now += 90_000;
  const xTx = h.chain.move(h.vault, x.decision.from, x.decision.to as TickRange, h.clock.now);
  h.history.paths.set(h.clock.now, UP);
  h.executions.set("x", { status: "confirmed", txHash: xTx });
  h.clock.now += 10_000;
  const z = copy(h.base, "z");
  edit(z);
  const to = z.decision.to as TickRange;
  z.decision.to = { tickLower: to.tickLower + 60, tickUpper: to.tickUpper + 60 };
  await h.scorer.observe(z, (await h.log.logDecision(z)).ref);
  await h.scorer.tick();
  h.clock.now += HORIZON;
  await h.scorer.tick();
  h.clock.now += 60_000;
  const before = h.scorer.vault("unichain-sepolia", h.vault);
  assert.equal(before.decisions.find((d) => d.meetingId === "x")?.status, "scored");
  await h.reader.poll();
  const after = h.restart();
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  assert.deepEqual(ledger(after.vault("unichain-sepolia", h.vault)), ledger(before));

  // The owner signs an older request after a newer one for the same move: the move is the older decision's.
  const o = await harness(2, 3);
  const own = ownMeeting(o);
  const older = copy(o.base, "older");
  own(older);
  await o.scorer.observe(older, (await o.log.logDecision(older)).ref);
  o.clock.now += 5 * 60_000;
  const newer = copy(o.base, "newer");
  own(newer);
  await o.scorer.observe(newer, (await o.log.logDecision(newer)).ref);
  o.clock.now += 60_000;
  const signed = o.chain.move(o.vault, older.decision.from, older.decision.to as TickRange, o.clock.now);
  o.history.paths.set(o.clock.now, UP);
  o.executions.set("older", { status: "confirmed", txHash: signed });
  await o.scorer.tick();
  o.clock.now += HORIZON;
  await o.scorer.tick();
  o.clock.now += 60_000;
  const was = o.scorer.vault("unichain-sepolia", o.vault);
  assert.equal(was.decisions.find((d) => d.meetingId === "older")?.status, "scored");
  await o.reader.poll();
  const again = o.restart();
  await again.restore("unichain-sepolia", o.vault, o.reader.vault("unichain-sepolia", o.vault));
  assert.deepEqual(ledger(again.vault("unichain-sepolia", o.vault)), ledger(was));
});

test("a restored decision whose vault's moves cannot be read is settled after three reads past its wait", async () => {
  const h = await harness(2, 3);
  const edit = ownMeeting(h);
  const x = copy(h.base, "x");
  edit(x);
  await h.scorer.observe(x, (await h.log.logDecision(x)).ref);
  h.clock.now += 60_000;
  await h.reader.poll();
  let down = false;
  const reads: number[] = [];
  const after = h.restart(undefined, {
    moves: async () => {
      reads.push(h.clock.now);
      if (down) throw new Error("mirror down");
      return [];
    },
  });
  await after.restore("unichain-sepolia", h.vault, h.reader.vault("unichain-sepolia", h.vault));
  down = true;
  const status = () => after.vault("unichain-sepolia", h.vault).decisions.find((d) => d.meetingId === "x")?.status;
  const decided = Date.parse(x.decision.decidedAt);
  await after.tick();
  h.clock.now = decided + 46 * 60_000;
  for (let i = 0; i < 3; i++) {
    await after.tick();
    await after.tick();
    assert.equal(status(), i < 2 ? "waiting" : "not-executed", `late read ${i + 1}`);
    h.clock.now += 61_000;
  }
  // The restore's read, one before the wait was over, then three late ones a minute apart: none on the ticks between.
  assert.equal(reads.length, 5);
});
