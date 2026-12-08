/**
 * Wires the agent's parts together: store, Memo log, executor, scorer and council over the given ports, plus the views
 * the HTTP API serves.
 */
import { Council, RISK_FUNDING_MULTIPLE, RISK_OI_CHANGE } from "./council.ts";
import { Executor } from "./executor.ts";
import { shareAt } from "./jobs.ts";
import { type Cluster, explorerTx, MemoLog } from "./memo.ts";
import { type AgentModel, DEFAULT_MODELS } from "./model.ts";
import type { Clock, MarketData, MemoWriter, VaultProgram, VaultState } from "./ports.ts";
import { Scorer } from "./scorer.ts";
import { AgentStore } from "./store.ts";
import {
  type AgentName,
  JOBS,
  type Job,
  type MeetingRecord,
  type MeetingSummary,
  type SignalsView,
  type Tier,
  type TrackRecord,
  type VaultSummary,
  type VaultView,
} from "./types.ts";

export interface AgentOptions {
  data: MarketData;
  program: VaultProgram;
  model: AgentModel;
  models?: Record<AgentName, string>;
  memoWriter: MemoWriter | null;
  cluster: Cluster;
  clock: Clock;
  /** The vaults this agent runs. */
  vaults: string[];
}

export class Agent {
  readonly store = new AgentStore();
  readonly memo: MemoLog;
  readonly executor: Executor;
  readonly scorer: Scorer;
  readonly council: Council;
  readonly vaults: string[];
  readonly #o: AgentOptions;

  constructor(options: AgentOptions) {
    this.#o = options;
    this.vaults = [...options.vaults];
    this.memo = new MemoLog({ writer: options.memoWriter, cluster: options.cluster, now: options.clock.now });
    this.executor = new Executor({
      program: options.program,
      store: this.store,
      clock: options.clock,
      explorer: (signature) => explorerTx(signature, options.cluster),
    });
    this.scorer = new Scorer({ program: options.program, store: this.store, memo: this.memo, clock: options.clock });
    this.council = new Council({
      data: options.data,
      program: options.program,
      model: options.model,
      models: options.models ?? DEFAULT_MODELS,
      store: this.store,
      memo: this.memo,
      executor: this.executor,
      scorer: this.scorer,
      clock: options.clock,
    });
  }

  has(vault: string): boolean {
    return this.vaults.includes(vault);
  }

  async vaultView(address: string): Promise<VaultView> {
    const vault = await this.#o.program.read(address);
    const reference = await this.#o.data.reference();
    const ageSec = (Date.parse(this.#o.clock.now()) - Date.parse(reference.at)) / 1000;
    const hedge = this.store.hedge(address);
    return {
      id: vault.address,
      name: vault.name,
      owner: vault.owner,
      agent: vault.agent,
      program: vault.program,
      pool: vault.pool,
      feeBps: vault.feeBps,
      price: vault.price,
      reference: { price: reference.price, at: reference.at, stale: !(ageSec <= 120) },
      valueUsd: vault.valueUsd,
      depositUsd: vault.depositUsd,
      feesUsd: vault.feesUsd,
      range: vault.range,
      holdings: vault.holdings,
      targetSolShare: vault.targetSolShare,
      tiers: this.scorer.tiers(vault),
      hedge: {
        deltaSol: vault.holdings.lpSol,
        paperShortSol: hedge.shortSol,
        targetRatio: hedge.targetRatio,
        on: hedge.on,
      },
      goal: vault.goal,
      paused: vault.paused,
      lastMoveAt: vault.lastActionAt.lp,
      pendingSignatures: this.store.signaturesOf(address).filter((s) => s.status === "pending").length,
    };
  }

  async vaultSummaries(): Promise<VaultSummary[]> {
    return Promise.all(
      this.vaults.map(async (address) => {
        const vault = await this.#o.program.read(address);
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
  }

  meetings(vault: string): MeetingSummary[] {
    return this.store.meetingsOf(vault).map(summary).reverse();
  }

  meeting(vault: string, id: string): MeetingRecord | undefined {
    const m = this.store.meeting(id);
    return m?.vault === vault ? m : undefined;
  }

  record(vault: string): TrackRecord {
    const results = this.store.resultsOf(vault);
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
    };
  }

  async tiers(vault: string) {
    const state = await this.#o.program.read(vault);
    const tiers = this.scorer.tiers(state);
    const limits = Object.fromEntries(
      JOBS.map((job) => [job, ([0, 1, 2, 3] as Tier[]).map((t) => shareAt(job, t))]),
    ) as Record<Job, number[]>;
    return { vault, tiers, limits, history: this.store.tierChangesOf(vault) };
  }

  async signals(vault: string): Promise<SignalsView> {
    const d = await this.#o.data.derivatives();
    const fundingVs7d = d.funding7dAvgHourly === 0 ? 1 : Math.abs(d.fundingHourly / d.funding7dAvgHourly);
    const oi = d.openInterestChange1h >= RISK_OI_CHANGE;
    const funding = fundingVs7d >= RISK_FUNDING_MULTIPLE;
    const pct = (r: number) => `${r >= 0 ? "+" : "−"}${Math.round(Math.abs(r) * 100)}%`;
    return {
      vault,
      at: this.#o.clock.now(),
      openInterestChange1h: d.openInterestChange1h,
      fundingHourly: d.fundingHourly,
      fundingVs7d,
      risk: oi || funding,
      wakeOn: oi
        ? `open interest ${pct(d.openInterestChange1h)} in 1h`
        : funding
          ? `funding ${fundingVs7d.toFixed(1)}× its 7-day average`
          : null,
      source: "coingecko",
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
    lines: m.decisions.map((d) => ({ job: d.job, choice: d.choice.kind, status: d.outcome.status })),
    memo: m.memo,
  };
}
