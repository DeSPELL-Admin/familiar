/**
 * Wires the agent's parts together: store, Memo log, executor, scorer and council over the given ports, plus the views
 * the HTTP API serves.
 */

import { VaultChat } from "./chat.ts";
import { Council, ForceOnce, REFERENCE_MAX_AGE_SEC } from "./council.ts";
import { type DepositReader, depositValueOf, type Flow, flowsUpTo, flowValuesOf } from "./deposits.ts";
import { Executor } from "./executor.ts";
import { type GoalReading, type GoalStatus, goalStatusOf, OwnerGoals, parseOwnerGoal } from "./goal.ts";
import { shareAt } from "./jobs.ts";
import { trackLedger, type ValuedFlow, type VsHold, vsHoldOf } from "./ledger.ts";
import { type Cluster, explorerTx, MemoLog } from "./memo.ts";
import { type AgentModel, DEFAULT_MODELS } from "./model.ts";
import { pairOf } from "./pairs.ts";
import type { PoolSource } from "./pools.ts";
import {
  type Clock,
  hasRange,
  type MarketData,
  type MemoWriter,
  positionClosed,
  type ReferenceQuote,
  type Sourced,
  type StakePool,
  type VaultProgram,
  type VaultState,
} from "./ports.ts";
import { Scorer } from "./scorer.ts";
import type { StatePart } from "./state.ts";
import { AgentStore } from "./store.ts";
import {
  type AgentName,
  type ForceAction,
  JOBS,
  type Job,
  type MarketReplayStamp,
  type MeetingRecord,
  type MeetingSummary,
  type PoolStats,
  type SignalsView,
  type SignatureRequest,
  type Tier,
  type TrackRecord,
  type VaultSummary,
  type VaultView,
} from "./types.ts";

export interface AgentOptions {
  data: MarketData;
  stakePool: StakePool;
  program: VaultProgram;
  model: AgentModel;
  models?: Record<AgentName, string>;
  memoWriter: MemoWriter | null;
  cluster: Cluster;
  clock: Clock;
  /** The vaults this agent runs at start. */
  vaults: string[];
  /**
   * Where the list comes from after that (the chain's vaults whose agent is this key). `refreshVaults` reads it, at
   * most once per LIST_MIN_GAP_MS, so an address the web just created is found without asking on every unknown path.
   */
  listVaults?: () => Promise<string[]>;
  /** A rehearsal's one forced choice (`SOL_AGENT_FORCE_ACTION`); none by default. */
  forceAction?: ForceAction | null;
  /** The vault it is for (`SOL_AGENT_FORCE_VAULT`); unset = any vault (the demo agent runs one). */
  forceVault?: string | null;
  /** Called after a meeting and after a signature answer or a fresh transaction: the state file writes then. */
  onChange?: () => void;
  /** The pool cards' numbers (`GET /pools`); none = an empty list. */
  pools?: PoolSource;
  /** The chain's deposit and withdrawal events per vault (chain mode); none = first meeting's value. */
  deposits?: DepositReader;
  /** The mainnet replay some demo vaults' scoring reads (DES-1042, market-replay.ts); none = every vault on today's. */
  marketReplay?: { stamp(vault: VaultState): MarketReplayStamp | null };
  /** How long the vault page waits for CoinGecko's reference price; default REFERENCE_VIEW_WAIT_MS. */
  referenceWaitMs?: number;
  /** How long the vault page reuses the reference price it read; default REFERENCE_VIEW_REUSE_MS. */
  referenceReuseMs?: number;
}

/**
 * How long the vault page waits for CoinGecko's reference price (DES-1072). The page answers inside the web's 8 s wait
 * even when CoinGecko is slow or its requests queue behind a rate limit: it then shows the last price it read, aged on
 * the chip, or "could not read".
 */
export const REFERENCE_VIEW_WAIT_MS = 1_500;

/**
 * How long the vault page reuses the reference price it read for a vault before asking CoinGecko again (DES-1072): a
 * minute, not the 15 s price cache, since an open page reads every 30 s and a Demo key's 10,000 calls a month must last.
 * CoinGecko updates the price every 20-60 s, so a reused one stays under the chip's 2-minute stale limit
 * (REFERENCE_MAX_AGE_SEC) and the chip shows its real age. Meetings read their own fresh price.
 */
export const REFERENCE_VIEW_REUSE_MS = 60_000;

/** The shortest gap between two reads of the vault list. */
export const LIST_MIN_GAP_MS = 15_000;

/** How many recent vault reads the goal keeps per vault. */
const RECENT_READS = 5;
/**
 * How far apart a vault read and a deposit or withdrawal must be to say which came first (DES-1031): a block's time is
 * whole seconds on the chain's clock, confirmation takes about a second, and the two clocks may differ by a few.
 */
const FLOW_CLOCK_SLACK_MS = 10_000;
/**
 * The oldest read the gain line pairs with (DES-1031): the record lists once a minute and a page reads every 30 s at
 * most, so a read this old means the page was closed or the agent restarted; the line then waits for a newer one.
 */
const GAIN_READ_MAX_AGE_MS = 150_000;
/** The gain line's reads are kept this far apart, so a page read every second keeps a few minutes, not seconds. */
const GAIN_READ_SPACING_MS = 5_000;

export class Agent {
  readonly store: AgentStore;
  readonly memo: MemoLog;
  readonly executor: Executor;
  readonly scorer: Scorer;
  readonly council: Council;
  /** The vault page's chat (DES-1010): Kit answers the owner, read-only. */
  readonly chat: VaultChat;
  /** The rehearsal's forced choice while it is still to be made. */
  readonly force: ForceOnce;
  readonly #o: AgentOptions;
  /** The last few vault reads per vault: the goal uses the newest one the deposit reader is complete through. */
  readonly #recentReads = new Map<string, VaultState[]>();
  /**
   * The vault page's reads per vault the gain line may pair with (DES-1031), `GAIN_READ_SPACING_MS` apart and none
   * older than `GAIN_READ_MAX_AGE_MS`: `#recentReads` keeps only one the record covers, often too near its listing.
   */
  readonly #gainReads = new Map<string, { readAt: string; valueUsd: number }[]>();
  /**
   * The last reference price the vault page read per vault and when (agent clock, ms): reused for
   * `referenceReuseMs`, and the answer for a page whose read does not answer in time.
   */
  readonly #lastReference = new Map<string, { envelope: Sourced<ReferenceQuote>; readAtMs: number }>();
  #vaults: string[];
  #listedAtMs = Number.NEGATIVE_INFINITY;
  #listing: Promise<void> | null = null;

  constructor(options: AgentOptions) {
    this.store = new AgentStore(options.clock);
    // Every read, the council's and the page's, sees the owner's saved goal (DES-1000).
    options = { ...options, program: new OwnerGoals(options.program, this.store.goals) };
    this.#o = options;
    this.#vaults = [...options.vaults];
    this.force = new ForceOnce(options.forceAction ?? null, options.forceVault ?? null);
    this.memo = new MemoLog({
      writer: options.memoWriter,
      cluster: options.cluster,
      now: () => options.clock.now(),
      onReserve: () => this.changed(),
    });
    this.executor = new Executor({
      program: options.program,
      store: this.store,
      clock: options.clock,
      explorer: (signature) => explorerTx(signature, options.cluster),
    });
    this.scorer = new Scorer({
      program: options.program,
      store: this.store,
      memo: this.memo,
      clock: options.clock,
      explorer: (signature) => explorerTx(signature, options.cluster),
    });
    this.chat = new VaultChat({
      model: options.model,
      models: options.models ?? DEFAULT_MODELS,
      store: this.store,
      program: options.program,
      clock: options.clock,
      vsHold: (vault) => this.measureVsHold(vault).value,
      onChange: () => this.changed(),
      // The council is made just below: these run only once a line asks to move.
      meet: (vault, wake) => this.council.meet(vault, wake),
      meeting: (vault) => this.council.running(vault),
      // Read again inside the hold: a meeting that ran since the chat's read may have changed the tier.
      lower: (vault, job, tier) =>
        this.council.hold(vault, async () => this.scorer.lowerForOwner(await options.program.read(vault), job, tier)),
      raise: (input) => this.executor.requestOwnerTier(input),
    });
    this.council = new Council({
      data: options.data,
      stakePool: options.stakePool,
      program: options.program,
      model: options.model,
      models: options.models ?? DEFAULT_MODELS,
      store: this.store,
      memo: this.memo,
      executor: this.executor,
      scorer: this.scorer,
      clock: options.clock,
      force: this.force,
      goalOf: (vault) => this.goalOf(vault),
      afterMeeting: () => this.changed(),
      ...(options.marketReplay ? { marketReplay: options.marketReplay } : {}),
    });
  }

  /**
   * The vault against just holding and its limit, or why it is not known. The Track record's figure with the chain's
   * deposits and withdrawals taken out; with the chain's flow reader it stops at the last vault read the flows are
   * complete through (a later read may hold a flow not read yet). A demo vault keeps its scripted figure, as it keeps
   * its deposit.
   */
  goalOf(vault: VaultState): GoalReading {
    const r = this.measureVsHold(vault);
    if (r.value === null) return { status: null, why: r.why };
    const status = goalStatusOf(r.value, vault.goal.maxBehindHold);
    return status ? { status, why: null } : { status: null, why: "no limit set" };
  }

  /** The vault against just holding (see `goalOf`), or why it is not known yet. */
  measureVsHold(vault: VaultState): VsHold {
    if (vault.provider === "demo") return { value: vault.goal.vsHold, why: null };
    const address = vault.address;
    const reads = [...(this.#recentReads.get(address) ?? []).filter((r) => r.readAt !== vault.readAt), vault].sort(
      (a, b) => Date.parse(a.readAt) - Date.parse(b.readAt),
    );
    const meetings = this.store.meetingsOf(address);
    const deposits = this.#o.deposits;
    if (!deposits) {
      this.#recentReads.set(address, [vault]);
      return vsHoldOf(meetings, vault);
    }
    void deposits.refresh(address);
    const flows = deposits.flows(address);
    const through = deposits.through(address);
    if (!flows || !through) {
      this.#recentReads.set(address, reads.slice(-RECENT_READS));
      return { value: null, why: "the vault's deposits and withdrawals are not read yet" };
    }
    const throughMs = Date.parse(through);
    const seen = (s: { readAt: string }) => Date.parse(s.readAt) <= throughMs;
    // Kept: the newest read the flows are complete through (however many reads came since), and the latest few after
    // it, one of which the next listing will cover.
    this.#recentReads.set(address, [
      ...reads.filter(seen).slice(-1),
      ...reads.filter((r) => !seen(r)).slice(-RECENT_READS),
    ]);
    // Each flow at the price of the read nearest to it, the latest reads included.
    const valued = flowValuesOf(vault, flows, (mint) => deposits.decimals(mint) ?? null, [
      ...meetings.map((m) => m.state),
      ...reads,
    ]);
    return vsHoldOf(
      meetings.filter((m) => seen(m.state)),
      reads.filter(seen).at(-1) ?? null,
      valued,
    );
  }

  /**
   * The read the gain line ("since deposit") is measured at (DES-1031): the newest page read or meeting snapshot the
   * chain's deposit record is complete through. The record lists at most once a minute, so the read now may already
   * hold a deposit or withdrawal it has not read; the gain pairs the read it picks with the flows up to that read's
   * time (`flowsUpTo`), so a flow is counted on both sides or on neither. A flow's time is its block's (whole seconds,
   * the chain's clock) and a read's is this machine's, so a read within `FLOW_CLOCK_SLACK_MS` of a flow may or may not
   * hold it, and one that close before the listing may hold a flow the listing did not see yet: neither is picked.
   * A read worth 0 (everything taken out) is a read like any other. null when no read qualifies, or the newest is
   * older than `GAIN_READ_MAX_AGE_MS` (the page was closed, the agent restarted): the line is hidden until one does.
   */
  #gainRead(vault: VaultState, flows: readonly Flow[]): { readAt: string; valueUsd: number } | null {
    const nowMs = Date.parse(this.#o.clock.now());
    const kept = (this.#gainReads.get(vault.address) ?? []).filter(
      (r) => nowMs - Date.parse(r.readAt) <= GAIN_READ_MAX_AGE_MS,
    );
    const newest = kept.at(-1);
    if (!newest || Date.parse(vault.readAt) - Date.parse(newest.readAt) >= GAIN_READ_SPACING_MS) {
      kept.push({ readAt: vault.readAt, valueUsd: vault.valueUsd });
    }
    this.#gainReads.set(vault.address, kept);
    const through = this.#o.deposits?.through(vault.address) ?? null;
    if (through === null) return null;
    const throughMs = Date.parse(through);
    const flowTimes = flows.map((f) => Date.parse(f.at));
    const clear = (r: { readAt: string }) => {
      const t = Date.parse(r.readAt);
      return (
        nowMs - t <= GAIN_READ_MAX_AGE_MS &&
        t <= throughMs - FLOW_CLOCK_SLACK_MS &&
        flowTimes.every((f) => Math.abs(f - t) > FLOW_CLOCK_SLACK_MS)
      );
    };
    return [...kept, ...this.store.meetingsOf(vault.address).map((m) => m.state)]
      .filter(clear)
      .reduce<{ readAt: string; valueUsd: number } | null>(
        (best, r) => (best === null || Date.parse(r.readAt) > Date.parse(best.readAt) ? r : best),
        null,
      );
  }

  /**
   * The owner's answer from the sign screen (`Executor.resolve`). A signed tier raise is put in the tier history at
   * once, at its block's time with its transaction and a Memo (DES-1038), instead of at the next meeting's read. A
   * meeting running then, or a read that does not show it yet, leaves it to the next meeting, which records it the same
   * way.
   */
  async answerSignature(id: string, answer: Parameters<Executor["resolve"]>[1]): Promise<SignatureRequest> {
    const request = await this.executor.resolve(id, answer);
    if (request.status === "signed" && request.choice.kind === "set_tier" && !request.tierChange) {
      try {
        await this.council.hold(request.vault, async () =>
          this.scorer.syncOwnerChanges(await this.#o.program.read(request.vault)),
        );
      } catch (error) {
        console.warn(
          `[tier] ${request.vault}: the signed raise waits for the next meeting: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return request;
  }

  /**
   * Saves the owner's goal for a vault (DES-1000). The caller checked that the owner asked: the web's proxy takes
   * only a write the vault's owner signed (sol/web lib/owner-check.ts), and that signature is good once, so the save
   * depends on nothing that can fail: not on a meeting running (a meeting reads the limit once, at its start, and
   * the next one meets at the new limit), nor on the chain read for the figure it answers with (null when that fails).
   * Returns the vault page's goal, or why the body is not a goal.
   */
  async setGoal(
    address: string,
    body: Record<string, unknown>,
  ): Promise<{ goal: VaultView["goal"]; error: null } | { goal: null; error: string }> {
    const parsed = parseOwnerGoal(body, this.#o.clock.now());
    if (!parsed.goal) return { goal: null, error: parsed.error };
    this.store.goals.set(address, parsed.goal);
    this.changed();
    try {
      return { goal: this.#goalView(await this.#o.program.read(address, { view: true })), error: null };
    } catch (error) {
      console.warn(
        `[goal] ${address}: saved, but the vault read failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        goal: { maxBehindHold: parsed.goal.maxBehindHold, vsHold: null, source: "owner", chosen: parsed.goal },
        error: null,
      };
    }
  }

  /**
   * The page's goal. The chain keeps no goal, so the adapter's vsHold is a fixed 0: the measured figure replaces it,
   * and until it is known (fewer than two points, the deposits not read yet) the page gets null, not a 0 that reads as
   * "even".
   */
  #goalView(vault: VaultState): VaultView["goal"] {
    const chosen = this.store.goals.get(vault.address) ?? null;
    return {
      maxBehindHold: vault.goal.maxBehindHold,
      vsHold: this.measureVsHold(vault).value,
      source: chosen ? "owner" : "default",
      chosen,
    };
  }

  /** The goal now, from a fresh view read (the goal watch). */
  async goalStatus(address: string): Promise<GoalStatus | null> {
    return this.goalOf(await this.#o.program.read(address, { view: true })).status;
  }

  /** The records changed outside a meeting (a signature answer, a fresh owner transaction). */
  changed(): void {
    this.#o.onChange?.();
  }

  /** The parts the state file keeps (`state.ts`); main adds the scored results and fee totals it owns. */
  stateParts(): Record<string, StatePart> {
    return { store: this.store, memo: this.memo, executor: this.executor, scorer: this.scorer, force: this.force };
  }

  get vaults(): readonly string[] {
    return this.#vaults;
  }

  has(vault: string): boolean {
    return this.#vaults.includes(vault);
  }

  /** Known now, or after reading the list again (no more often than LIST_MIN_GAP_MS). */
  async knows(vault: string): Promise<boolean> {
    if (this.has(vault)) return true;
    await this.refreshVaults().catch(() => undefined);
    return this.has(vault);
  }

  /** Reads the vault list again. A failed read keeps the last list and throws. */
  refreshVaults(options: { force?: boolean } = {}): Promise<void> {
    const list = this.#o.listVaults;
    if (!list) return Promise.resolve();
    if (this.#listing) return this.#listing;
    const now = Date.parse(this.#o.clock.now());
    if (!options.force && now - this.#listedAtMs < LIST_MIN_GAP_MS) return Promise.resolve();
    this.#listedAtMs = now;
    this.#listing = (async () => {
      try {
        this.#vaults = [...(await list())];
      } finally {
        this.#listing = null;
      }
    })();
    return this.#listing;
  }

  /** The pool cards: never fails, a pool CoinGecko could not answer for keeps its last numbers or nulls. */
  pools(): Promise<PoolStats[]> {
    return this.#o.pools?.pools() ?? Promise.resolve([]);
  }

  async vaultView(address: string): Promise<VaultView> {
    const vault = await this.#o.program.read(address, { view: true });
    // A CoinGecko outage must not take the vault page down: the chip says the reference could not be read.
    const envelope = await this.#viewReference(vault);
    const reference = envelope?.data ?? null;
    const chip = reference
      ? referenceChip(reference.at, Date.parse(this.#o.clock.now()))
      : { stale: true, ageSec: null, label: "CoinGecko ref · could not read" };
    const hedge = this.store.hedge(address);
    // Answered from what was read; the read runs behind, at most once a minute per vault.
    void this.#o.deposits?.refresh(address);
    const meetings = this.store.meetingsOf(address);
    const flows = this.#o.deposits?.flows(address) ?? null;
    const at = flows ? this.#gainRead(vault, flows) : null;
    const deposit = depositValueOf(
      vault,
      flows && at ? flowsUpTo(flows, at.readAt) : flows,
      (mint) => this.#o.deposits?.decimals(mint) ?? null,
      meetings.map((m) => m.state),
      // The Track record's startUsd: the first meeting with a price and a value (an empty new vault's is skipped).
      meetings.find((m) => m.state.price > 0 && m.state.valueUsd > 0)?.state.valueUsd ?? null,
    );
    return {
      id: vault.address,
      name: vault.name,
      owner: vault.owner,
      agent: vault.agent,
      program: vault.program,
      pool: vault.pool,
      pair: pairOf(vault),
      feeBps: vault.feeBps,
      price: vault.price,
      reference: {
        price: reference?.price ?? null,
        at: reference?.at ?? null,
        ...chip,
        provider: envelope?.provider ?? "coingecko",
        fetchedAt: envelope?.fetchedAt ?? this.#o.clock.now(),
      },
      valueUsd: vault.valueUsd,
      depositUsd: deposit.usd,
      depositSource: deposit.source,
      // DES-1031: with the chain's record and no read to pair with, the line is hidden rather than guessed.
      gainValueUsd: deposit.source !== "chain" ? vault.valueUsd : at ? at.valueUsd : null,
      feesUsd: vault.feesUsd,
      range: vault.range,
      // A vault with no range yet has no position either.
      positionOpen: hasRange(vault.range) && !positionClosed(vault),
      holdings: vault.holdings,
      targetSolShare: vault.targetSolShare,
      tiers: this.scorer.tiers(vault),
      hedge: {
        deltaSol: vault.holdings.lpSol,
        paperShortSol: hedge.shortSol,
        targetRatio: hedge.targetRatio,
        on: hedge.on,
      },
      goal: this.#goalView(vault),
      paused: vault.paused,
      lastMoveAt: this.store.lastMoveAt.get(address) ?? null,
      pendingSignatures: this.store.signaturesOf(address).filter((s) => s.status === "pending").length,
    };
  }

  /**
   * The reference price for the vault page (DES-1072): the one read for this vault less than `referenceReuseMs` ago,
   * else a new read, waited for at most `referenceWaitMs`. A read that fails or is late gives the last one this page
   * read for the vault, else null. A late read still lands and is kept for the next page.
   */
  async #viewReference(vault: VaultState): Promise<Sourced<ReferenceQuote> | null> {
    const last = this.#lastReference.get(vault.address);
    const nowMs = Date.parse(this.#o.clock.now());
    if (last && nowMs - last.readAtMs < (this.#o.referenceReuseMs ?? REFERENCE_VIEW_REUSE_MS)) return last.envelope;
    const read = this.#o.data.reference(vault).then(
      (envelope) => {
        this.#lastReference.set(vault.address, { envelope, readAtMs: Date.parse(this.#o.clock.now()) });
        return envelope;
      },
      () => null,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.#o.referenceWaitMs ?? REFERENCE_VIEW_WAIT_MS);
    });
    try {
      return (await Promise.race([read, late])) ?? this.#lastReference.get(vault.address)?.envelope ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One summary per vault that could be read: a vault whose read fails is left out (and logged), the others still
   * answer.
   */
  async vaultSummaries(): Promise<VaultSummary[]> {
    const vaults = [...this.vaults];
    const settled = await Promise.allSettled(
      vaults.map(async (address) => {
        const vault = await this.#o.program.read(address, { view: true });
        return {
          id: vault.address,
          name: vault.name,
          valueUsd: vault.valueUsd,
          tiers: tiersOf(vault),
          pendingSignatures: this.store.signaturesOf(address).filter((s) => s.status === "pending").length,
          lastMeetingAt: this.store.lastMeeting(address)?.endedAt ?? null,
        };
      }),
    );
    return settled.flatMap((r, i) => {
      if (r.status === "fulfilled") return [r.value];
      console.warn(`vault list: ${vaults[i]} left out, its read failed: ${String(r.reason)}`);
      return [];
    });
  }

  meetings(vault: string): MeetingSummary[] {
    return this.store.meetingsOf(vault).map(summary).reverse();
  }

  /**
   * A meeting exactly as stored and hashed: its Memo's hash is of this record, so anyone can check one against the
   * other. The page shortens a stored meeting's tool errors when it shows them (sol/web, DES-1073).
   */
  meeting(vault: string, id: string): MeetingRecord | undefined {
    const m = this.store.meeting(id);
    return m?.vault === vault ? m : undefined;
  }

  async record(vault: string): Promise<TrackRecord> {
    const results = this.store.resultsOf(vault);
    // The vault's last read ends the history; without it (an RPC outage) the history ends at the last meeting.
    const last = await this.#o.program.read(vault, { view: true }).catch(() => null);
    // Kept among the recent reads as the card keeps it, so a later visit can end at it once the flows are read through
    // it (a read now is nearly always newer than the flow listing).
    if (last) this.measureVsHold(last);
    const history = this.#flowFreeHistory(vault, last);
    const byJob = Object.fromEntries(
      JOBS.map((job) => {
        const mine = results.filter((r) => r.job === job);
        return [job, { scored: mine.length, beat: mine.filter((r) => r.vsBaseline > 0).length }];
      }),
    ) as TrackRecord["byJob"];
    return {
      vault,
      results,
      byJob,
      tierChanges: this.store.tierChangesOf(vault),
      memos: this.memo.forVault(vault),
      ledger: trackLedger(history.meetings, results, history.last, this.store.signaturesOf(vault), history.flows),
    };
  }

  /**
   * What the Track record's ledger is worked out from (DES-1029): the owner's deposits and withdrawals valued as the
   * position card values them (`measureVsHold`), and the history only as far as those flows are read through, so a flow
   * the reader has not seen yet cannot show as a gain or loss. Without the deposit reader, or before its first pass,
   * the whole history and no flows (a flow then shows as a jump, as before). When the vault can't be read now (an RPC
   * outage), the flows are valued against its latest read this run and the history ends where it ended.
   */
  #flowFreeHistory(
    vault: string,
    last: VaultState | null,
  ): { meetings: MeetingRecord[]; last: VaultState | null; flows: ValuedFlow[] | null } {
    const meetings = this.store.meetingsOf(vault);
    const deposits = this.#o.deposits;
    const reads = this.#recentReads.get(vault) ?? [];
    const byTime = (a: { readAt: string }, b: { readAt: string }) => Date.parse(a.readAt) - Date.parse(b.readAt);
    // What the flows are valued against (its mints and price): the read now, else the latest this run (a meeting's
    // snapshot has no mints).
    const basis = last ?? [...reads].sort(byTime).at(-1) ?? null;
    // A demo vault keeps its scripted figure on the card, so its record takes no flows out either.
    if (!deposits || !basis || basis.provider === "demo") return { meetings, last, flows: null };
    void deposits.refresh(vault);
    const flows = deposits.flows(vault);
    const through = deposits.through(vault);
    if (!flows || !through) return { meetings, last, flows: null };
    const throughMs = Date.parse(through);
    const seen = (s: { readAt: string }) => Date.parse(s.readAt) <= throughMs;
    const valued = flowValuesOf(basis, flows, (mint) => deposits.decimals(mint) ?? null, [
      ...meetings.map((m) => m.state),
      ...reads,
      ...(last ? [last] : []),
    ]);
    const end = last && seen(last) ? last : (reads.filter(seen).sort(byTime).at(-1) ?? null);
    return { meetings: meetings.filter((m) => seen(m.state)), last: end, flows: valued };
  }

  async tiers(vault: string) {
    const state = await this.#o.program.read(vault, { view: true });
    const tiers = this.scorer.tiers(state);
    const limits = Object.fromEntries(
      JOBS.map((job) => [job, ([0, 1, 2, 3] as Tier[]).map((t) => shareAt(job, t))]),
    ) as Record<Job, number[]>;
    return { vault, tiers, limits, history: this.store.tierChangesOf(vault) };
  }

  async signals(vault: string): Promise<SignalsView> {
    // A view: never checks on its own, so an unauthenticated page load cannot use up a wake.
    // The signals of the vault's base token. A vault that cannot be read fails the view: showing another coin's
    // signals as its own would mislead.
    const state = await this.#o.program.read(vault, { view: true });
    const envelope = await this.#o.data.outsideSignals(state, { view: true });
    const d = envelope.data;
    const avg = d.fundingAverage;
    return {
      vault,
      at: this.#o.clock.now(),
      openInterestChange1h: d.openInterestChange1h,
      fundingHourly: d.fundingHourly,
      fundingVs7d: avg !== null && avg.windowHours >= 7 * 24 - 1 ? d.fundingVsAverage : null,
      fundingVsAverage: d.fundingVsAverage,
      fundingAverageHours: avg?.windowHours ?? null,
      volatilityVsDay: d.volatilityVsDay,
      signals: d.signals.map((s) => ({ ...s })),
      risk: d.risk,
      wakeOn: d.signals.find((s) => s.on && s.text !== null)?.text ?? null,
      source: "mainnet-data",
      provider: envelope.provider,
      fetchedAt: envelope.fetchedAt,
    };
  }
}

function tiersOf(vault: VaultState): Record<Job, Tier> {
  return Object.fromEntries(JOBS.map((job) => [job, vault.tiers[job].tier])) as Record<Job, Tier>;
}

export function summary(m: MeetingRecord): MeetingSummary {
  return {
    id: m.id,
    number: m.number,
    wake: m.wake,
    endedAt: m.endedAt,
    lines: m.decisions.map((d) => ({
      job: d.job,
      choice: d.choice.kind,
      status: d.outcome.status,
      ...(d.forced ? { forced: true as const } : {}),
      ...(d.outcome.status === "executed" && d.outcome.explorer ? { explorer: d.outcome.explorer } : {}),
    })),
    memo: m.memo,
    ...(m.marketReplay ? { marketReplay: m.marketReplay } : {}),
  };
}

/** sol/data's reference chip: "CoinGecko ref · 12s ago", or "CoinGecko stale · 3m" past the limit. */
export function referenceChip(at: string, nowMs: number): { stale: boolean; ageSec: number | null; label: string } {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return { stale: true, ageSec: null, label: "CoinGecko stale · time unknown" };
  const age = Math.max(0, Math.floor((nowMs - t) / 1000));
  const short =
    age < 60
      ? `${age}s`
      : age < 3600
        ? `${Math.floor(age / 60)}m`
        : age < 86400
          ? `${Math.floor(age / 3600)}h`
          : `${Math.floor(age / 86400)}d`;
  if (age > REFERENCE_MAX_AGE_SEC) return { stale: true, ageSec: age, label: `CoinGecko stale · ${short}` };
  return { stale: false, ageSec: age, label: `CoinGecko ref · ${short} ago` };
}
