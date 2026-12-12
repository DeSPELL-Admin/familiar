/**
 * The council meeting: Lumen reads the market, Nyx pushes back, Kit decides, one job at a time.
 *
 *   read vault -> take in new scored results (tiers move) -> safety checks (token authorities, reference age)
 *   -> tools (CoinGecko signals, move/rebalance/hedge/LST economics) -> Lumen -> formula gates per job
 *   -> Nyx per job -> Kit picks per job -> executor (agent key inside the tier, signature request over it)
 *   -> one Memo for the meeting -> saved for the API
 *
 * Numbers come only from tools. The agents interpret and choose among the options the formula and the binding checks
 * leave; a failed or invalid model answer falls back to the cautious rule (Nyx opposes, Kit holds), never to an action.
 */
import { DEPEG_OFF, DEPEG_ON, DEPEG_WINDOW_HOURS, depegReading } from "./depeg.ts";
import type { Executor } from "./executor.ts";
import { FactTable, fillStatement } from "./facts.ts";
import { formatLimit, type GoalReading, goalDetail } from "./goal.ts";
import { POLICIES, shareAt } from "./jobs.ts";
import { NOT_TWO_POINTS } from "./ledger.ts";
import { replayPromptLine } from "./market-replay.ts";
import type { MemoLog } from "./memo.ts";
import { type AgentModel, DEFAULT_MODELS } from "./model.ts";
import { canStake, pairOf } from "./pairs.ts";
import type {
  Clock,
  HedgeInput,
  HedgePaper,
  LstEconomics,
  MarketData,
  OutsideSignals,
  RangeCandidate,
  RebalanceEconomics,
  ReferenceQuote,
  Sourced,
  StakePool,
  TokenCheck,
  VaultProgram,
  VaultState,
  VaultTokenSafety,
} from "./ports.ts";
import { hasRange, positionClosed } from "./ports.ts";
import { kitSchema, LUMEN_SCHEMA, nyxSchema, SYSTEM } from "./prompts.ts";
import type { Scorer } from "./scorer.ts";
import type { AgentStore } from "./store.ts";
import { shortCause, TOOL_NAMES, unreadReason } from "./tool-errors.ts";
import {
  type AgentName,
  type AgentTurn,
  FORCED_REASON,
  type ForceAction,
  type HedgeTrigger,
  JOBS,
  type Job,
  type JobChoice,
  type JobDecision,
  type MarketReplayStamp,
  type MeetingRecord,
  type Outcome,
  type OwnerOnlyReason,
  type SafetyCheck,
  type ScoredResult,
  type TierChange,
  type WakeReason,
} from "./types.ts";

/** A CoinGecko reference older than this is stale: price-dependent actions then need the owner. */
export const REFERENCE_MAX_AGE_SEC = 120;
/**
 * The pool price this far off the CoinGecko reference: the program refuses agent instructions (ReferenceMismatch, its
 * default 2%), and Nyx holds the on-chain jobs instead of asking the owner, who would trade at the off price. The
 * next meeting tries again; a gap back under REFERENCE_RETRY_GAP is the moment worth waking for.
 */
export const REFERENCE_MAX_GAP = 0.02;
export const REFERENCE_RETRY_GAP = 0.005;
/** The paper short is re-sized when it is this far off its target. */
export const HEDGE_DRIFT = 0.1;
/** Funding against the short above this per day halves the hedge. */
export const FUNDING_AGAINST_DAILY = 0.0005;
/** Hedge changes and stakes smaller than this are not worth an action. */
export const MIN_SOL = 0.01;

export class MeetingBusyError extends Error {}

/** How long a woken meeting waits for the owner's tier change from the chat before it reports busy. */
const HOLD_WAIT_MS = 2 * 60_000;

async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CouncilOptions {
  data: MarketData;
  stakePool: StakePool;
  program: VaultProgram;
  model: AgentModel;
  models?: Record<AgentName, string>;
  store: AgentStore;
  memo: MemoLog;
  executor: Executor;
  scorer: Scorer;
  clock: Clock;
  /** A rehearsal's one forced choice (`SOL_AGENT_FORCE_ACTION`), for the next meeting that can make it. */
  force?: ForceOnce;
  /** The vault against just holding and its limit (the vault page's figure); null when not known. */
  goalOf?: (vault: VaultState) => GoalReading;
  /** After each meeting, held or failed: the state file writes the records. */
  afterMeeting?: () => void;
  /** The mainnet replay some demo vaults' scoring reads (DES-1042): what their meetings record and say about it. */
  marketReplay?: { stamp(vault: VaultState): MarketReplayStamp | null };
}

/**
 * The action a rehearsal forces once, instead of the formula: devnet's market rarely lets a range move win, so the
 * owner-signature scene would never come up. Only the choosing is forced; Nyx's reference check, the tier, the limits
 * and the owner's signature still apply. A meeting that cannot make the choice (no range, no other candidate, the pool
 * off the reference, an error) gives it back for the next one.
 */
export class ForceOnce {
  #action: ForceAction | null;
  /** The vault it is for; null = any (the demo agent runs one vault). */
  readonly vault: string | null;

  /** The action set at start (SOL_AGENT_FORCE_ACTION), spent or not. */
  readonly #armed: ForceAction | null;

  constructor(action: ForceAction | null, vault: string | null = null) {
    this.#action = action;
    this.#armed = action;
    this.vault = vault;
  }

  get pending(): ForceAction | null {
    return this.#action;
  }

  /** The action still to be forced on this vault's meeting, if any. */
  pendingFor(vault: string): ForceAction | null {
    return this.vault === null || this.vault === vault ? this.#action : null;
  }

  claim(): ForceAction | null {
    const action = this.#action;
    this.#action = null;
    return action;
  }

  giveBack(action: ForceAction): void {
    this.#action ??= action;
  }

  /** For the state file: a forced choice once spent stays spent across a restart (a deploy must not force again). */
  dump(): { armed: ForceAction; vault: string | null; spent: boolean } | null {
    return this.#armed === null ? null : { armed: this.#armed, vault: this.vault, spent: this.#action === null };
  }

  restore(saved: { armed: ForceAction; vault: string | null; spent: boolean } | null): void {
    // Spent under the same setting: stays spent. A new setting (another action or vault) arms again.
    if (saved?.spent && saved.armed === this.#armed && saved.vault === this.vault) this.#action = null;
  }
}

/** What one meeting did with the forced choice: claimed it, and whether a decision used it. */
interface ForceTicket {
  claimed: ForceAction | null;
  used: boolean;
}

interface Wake {
  reason: WakeReason;
  detail: string;
  /** Every outside signal that woke it, when more than the first. */
  details?: string[];
}

/** What one job brings to Nyx and Kit. */
interface JobPlan {
  job: Job;
  options: string[];
  /** The choice behind each option (hold included). */
  choices: Record<string, JobChoice>;
  /** Close call: Nyx's objection can add "hold". */
  close: boolean;
  /** No "hold" can be added (a safety unstake). */
  forced: boolean;
  facts: string[];
  /** Why the job holds when it has no action. */
  holdReason: string;
  /** Only the owner may do it, whatever the tier (a depeg). */
  ownerOnly?: { reason: "Depeg"; detail: string };
  /** The vault is at its goal limit: an action that is not only smaller goes to the owner. */
  goalOwner?: { reason: "GoalLimit"; detail: string };
  /** The tools' cost estimate of an action, USD (an LP move's is its candidate row's). */
  costOf?: (choice: JobChoice, price: number) => number;
  /** A rehearsal forced the only option (`SOL_AGENT_FORCE_ACTION`). */
  forcedBy?: ForceAction;
  /** What Kit says of it, at Kit's turn. */
  forcedLine?: string;
}

interface LpRow {
  c: RangeCandidate;
  gain: number;
  threshold: number;
  ids: string[];
}

interface LpFacts {
  rows: LpRow[];
  movable: RangeCandidate[];
  /** The position is closed (DES-991): "hold" is staying out, "enter" the way back in. */
  out: boolean;
  /** Some range (kept or moved to) earns more fees than its LVR: no reason to leave the pool. */
  paysLvr: boolean;
  /** Every candidate that is a move (not hold, not the range the vault has), bar or no bar. */
  moves: LpRow[];
  /** What a rehearsal forces: the re-centered move with a swap, or else the best move. */
  rehearsal: RangeCandidate | null;
}

export class Council {
  readonly #o: CouncilOptions;
  readonly #models: Record<AgentName, string>;
  readonly #running = new Set<string>();
  /** The replayed hour of each running meeting's vault (DES-1042), for its prompts and its record. */
  readonly #replays = new Map<string, MarketReplayStamp>();
  /** The vaults whose running meeting got its scoring tools' answers: only those meetings record the replayed hour. */
  readonly #replayRead = new Set<string>();
  /** The owner's tier changes from the chat running now, by vault (see `hold`). */
  readonly #holds = new Map<string, Promise<void>>();

  constructor(options: CouncilOptions) {
    this.#o = options;
    this.#models = options.models ?? DEFAULT_MODELS;
  }

  /** Whether a meeting for the vault is running now. */
  running(vaultAddress: string): boolean {
    return this.#running.has(vaultAddress);
  }

  /**
   * Runs `work` alone on the vault, as a meeting would: MeetingBusyError when a meeting runs now (or another hold), and
   * a meeting woken meanwhile waits for it to end, then runs (no wake is lost). The owner's tier change from the chat
   * (DES-1012), short: a read and one transaction.
   */
  async hold<T>(vaultAddress: string, work: () => Promise<T>): Promise<T> {
    if (this.#running.has(vaultAddress) || this.#holds.has(vaultAddress)) {
      throw new MeetingBusyError(`a meeting for ${vaultAddress} is already running`);
    }
    const run = work();
    const done = run.then(
      () => {},
      () => {},
    );
    this.#holds.set(vaultAddress, done);
    try {
      return await run;
    } finally {
      this.#holds.delete(vaultAddress);
    }
  }

  /** Runs one meeting for the vault. One meeting per vault at a time; it waits for a hold (see `hold`). */
  async meet(vaultAddress: string, wake: Wake): Promise<MeetingRecord> {
    const held = this.#holds.get(vaultAddress);
    if (held) await waitAtMost(held, HOLD_WAIT_MS);
    if (this.#running.has(vaultAddress) || this.#holds.has(vaultAddress))
      throw new MeetingBusyError(`a meeting for ${vaultAddress} is already running`);
    this.#running.add(vaultAddress);
    const ticket: ForceTicket = { claimed: null, used: false };
    try {
      return await this.#meet(vaultAddress, wake, ticket);
    } finally {
      this.#running.delete(vaultAddress);
      if (ticket.claimed && !ticket.used) this.#o.force?.giveBack(ticket.claimed);
      this.#o.afterMeeting?.();
    }
  }

  async #meet(address: string, wake: Wake, ticket: ForceTicket): Promise<MeetingRecord> {
    const { data, program, store, clock } = this.#o;
    const startedAt = clock.now();
    const vault = await program.read(address);
    // Read before the tools: the replay's hour is the count of this vault's meetings that read it, this one not yet in.
    const replay = this.#o.marketReplay?.stamp(vault) ?? null;
    this.#replayRead.delete(address);
    if (replay) this.#replays.set(address, replay);
    else this.#replays.delete(address);

    // Scored results first: the tiers this meeting uses already include them.
    const tierChanges: TierChange[] = await this.#o.scorer.syncOwnerChanges(vault);
    const since = store.scoredUntil.get(address) ?? null;
    // Results at exactly `since` come again; the scorer drops the ones it already took in, by id.
    const scored = (await data.scored(address, since)).filter((r) => since === null || r.at >= since);
    // Lowering now, so this meeting already acts under the lower limit; raising waits for the checks and the end.
    tierChanges.push(...(await this.#o.scorer.apply(vault, scored, { phase: "start" })));

    const number = store.meetingsOf(address).length + 1;
    const id = `${address}-m${number}`;
    const pair = pairOf(vault);
    const facts = new FactTable(pair.base);
    const turns: AgentTurn[] = [];
    const say = (agent: AgentName, job: Job | null, text: string, model = "rules") =>
      turns.push({ agent, job, text, template: text, model });

    // ---- safety checks
    facts.stamp("vault_state", { provider: vault.provider, fetchedAt: vault.readAt });
    const checks = await this.#safety(vault);
    // An unreadable reference is stale: price-dependent actions then need the owner, the rest goes on.
    const referenceEnvelope = await data.reference(vault).catch((error: unknown) => error);
    const reference = referenceEnvelope instanceof Error ? null : (referenceEnvelope as { data: ReferenceQuote }).data;
    const ageSec = reference ? Math.max(0, (Date.parse(clock.now()) - Date.parse(reference.at)) / 1000) : Number.NaN;
    // NaN (an unreadable price or time) is stale too.
    const stale = !(ageSec <= REFERENCE_MAX_AGE_SEC);
    checks.push({
      name: "reference-fresh",
      subject: `CoinGecko ${pair.base}/USD`,
      ok: !stale,
      detail: reference
        ? `${Math.round(ageSec)} s old (limit ${REFERENCE_MAX_AGE_SEC} s)`
        : `could not read it (${shortCause(message(referenceEnvelope))})`,
    });
    facts.add("Pool price", vault.price, "price", "vault_state", "devnet");
    let drift: string | null = null;
    if (reference && !(referenceEnvelope instanceof Error)) {
      facts.stamp("simple_price", referenceEnvelope as Sourced<ReferenceQuote>);
      facts.add("CoinGecko reference", reference.price, "price", "simple_price", "mainnet-data");
      // Only a fresh reference says the pool is off: a stale one is the StaleReference case (the owner may sign).
      if (!stale && reference.price > 0 && vault.price > 0) {
        const gap = Math.abs(vault.price / reference.price - 1);
        const near = gap <= REFERENCE_MAX_GAP;
        facts.add("Pool vs reference gap", gap, "ratio", "simple_price", "mainnet-data");
        checks.push({
          name: "reference-near-pool",
          subject: `Pool vs CoinGecko ${pair.base}/USD`,
          ok: near,
          detail: `${(gap * 100).toFixed(2)}% apart (limit ${REFERENCE_MAX_GAP * 100}%)`,
        });
        if (!near) {
          drift = `Pool price is ${(gap * 100).toFixed(2)}% off CoinGecko (over ${REFERENCE_MAX_GAP * 100}%): a trade now would be at an off price, so on-chain jobs hold until the next meeting`;
        }
      }
    }
    facts.add("Vault value", vault.valueUsd, "usd", "vault_state", "devnet");
    const goalReading = this.#o.goalOf?.(vault) ?? null;
    const goal = goalReading?.status ?? null;
    if (goalReading?.why && goalReading.why !== NOT_TWO_POINTS) {
      say(
        "nyx",
        null,
        `Not measured against just holding (${goalReading.why}): the goal's limit is not checked this meeting.`,
      );
    }
    if (goal) {
      facts.add("Vault vs. just holding", goal.vsHold, "ratio", "vault_state", "devnet");
      facts.add("Goal limit behind holding", goal.maxBehindHold, "ratio", "vault_state", "devnet");
    }
    // At the limit no tier goes up: the results wait (in order) for a meeting under the limit.
    const raiseFrom = goal?.state === "over" ? [] : scored;

    const unsafe = checks.filter((c) => !c.ok && c.name !== "reference-fresh" && c.name !== "reference-near-pool");
    if (unsafe.length > 0) {
      const reason = unsafe.map((c) => `${c.subject}: ${c.detail}`).join("; ");
      say("nyx", null, `Token check failed (${reason}). Nothing moves until it passes.`);
      const decisions = JOBS.map((job) => blocked(job, vault, reason));
      // No raise on an unsafe vault: those results wait for a meeting whose checks pass.
      return this.#finish({
        id,
        number,
        vault,
        wake,
        startedAt,
        checks,
        facts,
        turns,
        decisions,
        tierChanges,
        scored: [],
        lvr24hUsd: null,
      });
    }
    // A raise that waited out a running wait goes now, before acting, if that wait has passed.
    tierChanges.push(...(await this.#o.scorer.apply(vault, raiseFrom, { phase: "safe" })));

    // ---- tools
    // Only SOL has a liquid staking token: another base's LST job holds, and its tools are not read.
    const stakeable = canStake(pair);
    const settled = await Promise.allSettled([
      data.outsideSignals(vault),
      // At the goal's limit every LP move waits for the owner: coming back is priced as the owner's reopening.
      data.moveEconomics(vault, { ownerSigns: goal?.state === "over" }),
      data.rebalanceEconomics(vault),
      data.hedgePaper(vault, this.#hedgeInput(vault)),
      stakeable ? data.lstEconomics(vault) : Promise.resolve(noLst(vault)),
      stakeable ? this.#o.stakePool.poolRatio() : Promise.resolve(vaultStamped(vault, null)),
    ] as const);
    const unread = settled.flatMap((r, i) =>
      r.status === "rejected" ? [{ tool: TOOL_NAMES[i] ?? `tool ${i}`, message: message(r.reason) }] : [],
    );
    if (unread.length > 0) {
      // Deciding on part of the picture is not safe: nothing moves, and the meeting (with its tier changes) is kept.
      // Each cause once, in a few words (DES-1073): CoinGecko's own error is a long sentence with a link.
      const reason = unreadReason(unread);
      say("nyx", null, `${reason}. Nothing moves until the tools answer.`);
      const decisions = JOBS.map((job) => blocked(job, vault, reason));
      return this.#finish({
        id,
        number,
        vault,
        wake,
        startedAt,
        checks,
        facts,
        turns,
        decisions,
        tierChanges,
        scored: raiseFrom,
        lvr24hUsd: null,
      });
    }
    // The scoring tools answered: this meeting read its replayed hour (a blocked one did not, and the next reads it).
    if (this.#replays.has(address)) this.#replayRead.add(address);
    const [signalsEnv, candidatesEnv, rebalanceEnv, hedgeEnv, lstEnv, poolEnv] = settled.map(
      (r) => (r as PromiseFulfilledResult<unknown>).value,
    ) as [
      Sourced<OutsideSignals>,
      Sourced<RangeCandidate[]>,
      Sourced<RebalanceEconomics>,
      Sourced<HedgePaper>,
      Sourced<LstEconomics>,
      Sourced<number | null>,
    ];
    facts.stamp("outside_signals", signalsEnv);
    facts.stamp("move_economics", candidatesEnv);
    facts.stamp("rebalance_economics", rebalanceEnv);
    facts.stamp("hedge_paper", hedgeEnv);
    facts.stamp("lst_economics", lstEnv);
    facts.stamp("stake_pool", poolEnv);
    const outside = signalsEnv.data;
    // A vault with no range yet has nothing to move (its candidates would be scored against a 0..0 range): LP holds.
    const ranged = hasRange(vault.range);
    const candidates = ranged ? candidatesEnv.data : [];
    const rebalance = rebalanceEnv.data;
    const hedge = hedgeEnv.data;
    const lst = lstEnv.data;
    // sol/data judges the signals (thresholds in one place); a missing value never counts.
    const risk = outside.risk;
    if (outside.openInterestChange1h !== null) {
      facts.add("Open interest change, 1 h", outside.openInterestChange1h, "ratio", "outside_signals", "mainnet-data");
    }
    if (outside.fundingHourly !== null) {
      facts.add("Funding per hour", outside.fundingHourly, "ratio", "outside_signals", "mainnet-data");
    }
    if (outside.fundingVsAverage !== null && outside.fundingAverage !== null) {
      const window = averageWindow(outside.fundingAverage.windowHours);
      facts.add(
        `Funding vs its ${window} average`,
        outside.fundingVsAverage,
        "multiple",
        "outside_signals",
        "mainnet-data",
      );
    }
    if (outside.volatilityVsDay !== null) {
      facts.add(
        "Volatility, last hour vs the day",
        outside.volatilityVsDay,
        "multiple",
        "outside_signals",
        "mainnet-data",
      );
    }
    const riskLines = outside.signals.flatMap((sig) => (sig.on && sig.text !== null ? [sig.text] : []));

    // ---- Lumen
    const lp = this.#lpFacts(facts, vault, candidates);
    const lumen = await this.#ask(
      address,
      "lumen",
      SYSTEM.lumen,
      this.#lumenPrompt(vault, wake, facts),
      LUMEN_SCHEMA,
      facts,
    );
    const proposed = parseProposed(lumen?.answer) ?? lp.movable.map((c) => c.id);
    if (lumen) turns.push(lumen.turn);
    else say("lumen", null, "The model did not answer, so every candidate range is scored.");

    // ---- formula gates per job
    // A rehearsal's forced range move takes the LP job's choosing, once, when there is a move to make.
    // Not while the pool is off CoinGecko: Nyx holds every on-chain job, so the move waits for the next meeting.
    if (ranged && !drift && lp.rehearsal && this.#o.force?.pendingFor(address) === "range_move") {
      ticket.claimed = this.#o.force.claim();
    }
    const lpPlan = ticket.claimed === "range_move" ? this.#forcedLpPlan(facts, lp) : this.#lpPlan(lp, proposed, vault);
    const plans: JobPlan[] = [
      lpPlan,
      this.#rebalancePlan(facts, rebalance, pair.base),
      this.#hedgePlan(facts, vault, hedge, risk),
      stakeable
        ? this.#lstPlan(facts, lst, poolEnv.data, vault.mints.jitoSol !== null, positionClosed(vault))
        : noLstPlan(`${pair.base} has no liquid staking token (only SOL stakes, into JitoSOL): nothing to stake`),
    ];

    // ---- Nyx
    const verdicts = new Map<Job, "pass" | "oppose">();
    if (drift) {
      // The pool is off the reference: no on-chain trade, by the agent or the owner (the owner would trade at the off
      // price). Nyx holds those jobs before Kit chooses; the paper hedge is no trade and goes on.
      const held = plans.filter((p) => p.job !== "hedge" && p.options.some((o) => o !== "hold"));
      for (const plan of held) {
        plan.options = ["hold"];
        plan.forced = false;
        plan.holdReason = drift;
        delete plan.ownerOnly;
        verdicts.set(plan.job, "oppose");
      }
      if (held.length > 0) say("nyx", null, `${drift}: ${held.map((p) => p.job).join(", ")}.`);
    }
    if (goal?.state === "over") {
      // At the limit nothing on chain goes alone (an unstake back to SOL only makes the vault smaller and goes on).
      const limit = formatLimit(goal.maxBehindHold);
      const detail = `The vault is at its ${limit} limit against just holding (${goalDetail(goal)}): the owner signs every on-chain move`;
      // Leaving the pool still goes alone (it only stops fees and LVR); a plan whose only move is that is not asked.
      const asked = plans.filter(
        (p) =>
          p.job !== "hedge" &&
          p.options.some(
            (o) => o !== "hold" && p.choices[o]?.kind !== "unstake" && p.choices[o]?.kind !== "close_range",
          ),
      );
      for (const plan of asked) plan.goalOwner = { reason: "GoalLimit", detail };
      const jobs = asked.length > 0 ? ` (${asked.map((p) => p.job).join(", ")})` : "";
      say(
        "nyx",
        null,
        `At the ${limit} limit against just holding: every on-chain move waits for the owner${jobs}, and no tier goes up.`,
      );
    } else if (goal?.state === "near") {
      say("nyx", null, `Careful, ${goalDetail(goal)}. At the limit every on-chain move waits for the owner.`);
    }
    const active = plans.filter((p) => p.options.some((o) => o !== "hold"));
    if (active.length > 0) {
      const nyx = await this.#ask(
        address,
        "nyx",
        SYSTEM.nyx,
        this.#nyxPrompt(vault, active, facts, checks, riskLines),
        nyxSchema(active.map((p) => p.job)),
        facts,
        (answer) =>
          statementsOf(
            answer,
            active.map((p) => p.job),
          ),
      );
      for (const plan of active) {
        const verdict = nyx ? verdictOf(nyx.answer, plan.job) : null;
        verdicts.set(plan.job, verdict ?? "oppose");
        const turn = nyx?.jobTurns?.get(plan.job);
        if (turn) turns.push(turn);
        else say("nyx", plan.job, "The model did not answer, so I oppose acting alone on this.");
      }
    }
    for (const plan of active) {
      if (verdicts.get(plan.job) === "oppose" && plan.close && !plan.forced && !plan.options.includes("hold")) {
        plan.options.push("hold");
      }
    }

    // ---- Kit
    const picks = new Map<Job, string>();
    /** Jobs held only because Kit did not answer: not a decision to drop their requests. */
    const undecided = new Set<Job>();
    const toChoose = plans.filter((p) => p.options.length > 1);
    for (const plan of plans) if (plan.options.length === 1) picks.set(plan.job, plan.options[0] as string);
    if (active.length > 0) {
      const options = Object.fromEntries(toChoose.map((p) => [p.job, p.options]));
      const kit = await this.#ask(
        address,
        "kit",
        SYSTEM.kit,
        this.#kitPrompt(vault, plans, verdicts, lumen?.turn.text ?? null, facts),
        kitSchema(options),
        facts,
      );
      const chosen = kit ? choicesOf(kit.answer, toChoose) : null;
      if (kit && chosen) {
        turns.push(kit.turn);
        for (const [job, option] of chosen) picks.set(job, option);
      } else {
        say("kit", null, "The model did not answer, so nothing is done alone this meeting beyond forced safety steps.");
        // A forced plan (giving the LP its SOL back, a depeg for the owner) is a safety step, not a choice: it stays.
        for (const plan of plans) {
          if (plan.forced) continue;
          picks.set(plan.job, "hold");
          // Only a job the formula wanted to act on was left undecided; one the formula held itself was decided.
          if (plan.options.some((o) => o !== "hold")) undecided.add(plan.job);
        }
      }
    } else {
      say("kit", null, "Nothing clears its bar this meeting, so every job holds.");
    }
    // A rehearsal's forced choice is Kit's to announce, after Nyx has spoken.
    for (const plan of plans) if (plan.forcedLine) say("kit", plan.job, plan.forcedLine);
    // ---- act, one job after another (LP first)
    const decisions: JobDecision[] = [];
    for (const plan of plans) {
      let option = picks.get(plan.job) ?? "hold";
      // A range move that swapped back to the target ratio re-centers the vault: no separate rebalancing swap in the
      // same meeting. A move without a swap leaves the ratio as it was, and one that waits for the owner or failed
      // changed nothing, so the swap still goes ahead.
      if (plan.job === "rebalance" && option === "swap" && decisions.some((d) => d.job === "lp" && swapMoved(d))) {
        option = "hold";
        plan.holdReason = "The range move re-centered the ratio, so no separate swap";
      }
      const choice = plan.choices[option] ?? { kind: "hold" };
      const nyx = verdicts.get(plan.job) ?? "skip";
      decisions.push(await this.#act(id, vault, plan, choice, nyx, { stale, quote: reference }, lp, hedge));
    }
    // The range the vault keeps after this meeting (the one it moved to, if it moved): its expected LVR over the next
    // day, for the Track record's expected-vs-realized.
    const lpDecision = decisions.find((d) => d.job === "lp");
    // The forced choice is spent once it was tried: sent, sent to the owner, or failed. Waiting for the job's cooldown
    // is not a try, so the next meeting makes it.
    const tried = ["executed", "needs-signature", "failed"];
    if (lpDecision?.forced && tried.includes(lpDecision.outcome.status)) ticket.used = true;
    const kept =
      lpDecision?.outcome.status === "executed" &&
      (lpDecision.choice.kind === "move_range" || lpDecision.choice.kind === "close_range")
        ? lpDecision.choice.candidate
        : "hold";
    const lvr24hUsd = lp.rows.find((r) => r.c.id === kept)?.c.lvrUsd ?? null;
    this.#expireDropped(vault.address, id, decisions, undecided);
    return this.#finish({
      id,
      number,
      vault,
      wake,
      startedAt,
      checks,
      facts,
      turns,
      decisions,
      tierChanges,
      scored: raiseFrom,
      lvr24hUsd,
    });
  }

  // ------------------------------------------------------------------------------------------------ checks

  /** sol/data's token safety verdict, one check per token. A check that cannot run blocks like a failed one. */
  async #safety(vault: VaultState): Promise<SafetyCheck[]> {
    let safety: VaultTokenSafety;
    try {
      safety = (await this.#o.data.tokenSafety(vault)).data;
    } catch (error) {
      return [
        {
          name: "token-safety",
          subject: "Vault tokens",
          ok: false,
          detail: `token safety could not be checked: ${message(error)}`,
        },
      ];
    }
    const checks: SafetyCheck[] = safety.tokens.map((t) => ({
      name: "token-safety",
      subject: tokenLabel(t),
      ok: t.ok,
      detail: t.ok
        ? t.notes.join(" ") || "nobody can mint or freeze it"
        : t.blocks.join(" ") || "the token check did not pass",
    }));
    // A verdict that blocks without naming a token (an empty token list) still blocks.
    if (!safety.ok && checks.every((c) => c.ok)) {
      checks.push({
        name: "token-safety",
        subject: "Vault tokens",
        ok: false,
        detail: safety.blocks.join(" ") || "the token check did not pass",
      });
    }
    return checks;
  }

  // ------------------------------------------------------------------------------------------------ jobs

  #lpFacts(facts: FactTable, vault: VaultState, all: RangeCandidate[]): LpFacts {
    const candidates = all.filter((c) => !c.rehearsal);
    const net = (c: RangeCandidate) => c.feeUsd - c.lvrUsd - c.costUsd;
    const hold = candidates.find((c) => c.id === "hold");
    const holdNet = hold ? net(hold) : 0;
    const out = positionClosed(vault);
    const rows: LpRow[] = candidates.map((c) => {
      const exit = c.id === "exit";
      // Leaving earns nothing and pays no LVR: its cost and what it closes say it all.
      const ids = exit
        ? []
        : [
            facts.add(`${c.label}: fees, 24 h`, c.feeUsd, "usd", "move_economics", "mainnet-data"),
            facts.add(`${c.label}: LVR, 24 h`, c.lvrUsd, "usd", "move_economics", "mainnet-data"),
          ];
      if (!(out && c.id === "hold"))
        ids.push(facts.add(`${c.label}: cost`, c.costUsd, "usd", "move_economics", "mainnet-data"));
      const gain = net(c) - holdNet;
      // Leaving pays for a way back too, so it must clear the bar twice (DES-991): one margin to leave, one to return.
      const threshold = (exit ? 2 : 1) * Math.max(2 * c.costUsd, 0.001 * vault.valueUsd);
      if (c.id !== "hold") {
        const over = out ? "staying out" : "holding";
        ids.push(facts.add(`${c.label}: gain over ${over}`, gain, "usd", "move_economics", "mainnet-data"));
        ids.push(facts.add(`${c.label}: bar to clear`, threshold, "usd", "move_economics", "mainnet-data"));
        // A move without a swap: what it reopens and how far, the program's limit on it (the vault's own numbers).
        if (c.movedUsd !== undefined) {
          const what = exit ? "LP value closed" : out ? "LP value reopened" : "LP value moved";
          ids.push(facts.add(`${c.label}: ${what}`, c.movedUsd, "usd", "vault_state", "devnet"));
        }
        if (c.shiftWidths !== undefined) {
          ids.push(facts.add(`${c.label}: shift, range widths`, c.shiftWidths, "multiple", "vault_state", "devnet"));
        }
      }
      return { c, gain, threshold, ids };
    });
    // A candidate that is the range the vault already has is no move, whatever the tool says it gains. Leaving keeps
    // the range as the last one, and coming back may reopen it: both are moves.
    const same = (c: RangeCandidate) =>
      c.id !== "exit" && c.id !== "enter" && c.lower === vault.range.lower && c.upper === vault.range.upper;
    const paysLvr = !out && candidates.some((c) => c.id !== "exit" && c.feeUsd > c.lvrUsd);
    const moves = rows.filter((r) => r.c.id !== "hold" && !same(r.c)).sort((a, b) => b.gain - a.gain);
    // One margin both ways (DES-991): leaving and coming back each clear the bar over the other, so a vault does not
    // go in and out on noise. Leaving only when no range pays its LVR.
    const movable = moves.filter((r) => r.gain > r.threshold && !(r.c.id === "exit" && paysLvr)).map((r) => r.c);
    const rehearsal = all.find((c) => c.rehearsal && !same(c)) ?? moves.find((r) => r.c.id !== "exit")?.c ?? null;
    return { rows, movable, moves, rehearsal, out, paysLvr };
  }

  /**
   * A rehearsal's forced range move: the move that gains the most over keeping the range, bar or no bar, as the only
   * option (Nyx cannot add a hold and a failed Kit keeps it, like a safety step). Everything after the choosing is as
   * usual.
   */
  #forcedLpPlan(facts: FactTable, lp: LpFacts): JobPlan {
    const c = lp.rehearsal as RangeCandidate;
    const net = (x: RangeCandidate) => x.feeUsd - x.lvrUsd - x.costUsd;
    const hold = lp.rows.find((r) => r.c.id === "hold")?.c;
    const extra = c.rehearsal
      ? [
          facts.add(`${c.label}: cost`, c.costUsd, "usd", "move_economics", "mainnet-data", { forced: true }),
          facts.add(`${c.label}: amount to swap`, c.swapUsd, "usd", "move_economics", "mainnet-data", { forced: true }),
        ]
      : [];
    const mark = facts.add(
      `${c.label}: ${FORCED_REASON}, gain over holding`,
      net(c) - (hold ? net(hold) : 0),
      "usd",
      "move_economics",
      "mainnet-data",
      { forced: true },
    );
    return {
      job: "lp",
      options: [c.id],
      choices: {
        hold: { kind: "hold" },
        [c.id]: moveChoice(c),
      },
      close: false,
      forced: true,
      facts: [...lp.rows.flatMap((r) => r.ids), ...extra, mark],
      holdReason: "The forced (rehearsal) move could not be made",
      forcedBy: "range_move",
      forcedLine: `Forced (rehearsal): ${c.label} instead of the formula's choice. The tier, its limit and the owner's signature still apply.`,
    };
  }

  #lpPlan(lp: LpFacts, proposed: readonly string[], vault: VaultState): JobPlan {
    const ranged = hasRange(vault.range);
    const inside = vault.price >= vault.range.lower && vault.price < vault.range.upper;
    // Lumen picks among re-centered ranges; a move without a swap is the one range the tokens fill, not a pick.
    const passing = lp.rows
      .filter((r) => lp.movable.includes(r.c) && (r.c.swap === false || proposed.includes(r.c.id)))
      .sort((a, b) => b.gain - a.gain);
    const choices: Record<string, JobChoice> = { hold: { kind: "hold" } };
    for (const r of passing) {
      choices[r.c.id] = lpChoice(r.c);
    }
    const best = passing[0];
    const ranges = lp.moves.filter((r) => r.c.id !== "exit");
    const exit = lp.moves.find((r) => r.c.id === "exit");
    return {
      job: "lp",
      options: passing.length > 0 ? passing.map((r) => r.c.id) : ["hold"],
      choices,
      close: best ? best.gain < 2 * best.threshold : false,
      forced: false,
      facts: lp.rows.flatMap((r) => r.ids),
      holdReason: !ranged
        ? "No range yet: the owner places the vault's first range"
        : passing.length > 0
          ? lp.out
            ? "Kit kept the vault out of the pool"
            : "Kit kept the range"
          : lp.out
            ? "Out of the pool: coming back does not gain more than its bar over staying out"
            : exit && !lp.paysLvr && ranges.every((r) => !lp.movable.includes(r.c))
              ? "No range earns more fees than its LVR, but leaving the pool does not yet gain more than its bar"
              : inside && ranges.length === 0
                ? "The price is inside the range: the LP's own tokens fill it as it is, so there is no move without a swap"
                : ranges.length === 0
                  ? "The price is less than a tick spacing outside the range: the range next to it is this one, so there is no move"
                  : "No candidate range gains more than its bar over keeping the range",
    };
  }

  /**
   * Rebalance (DES-966): when the vault's SOL share is off its target, swap in our pool only if the swap's expected
   * gain is more than twice its cost (rebalance_economics' bar); otherwise hold and say why. The tier limit (0/10/25/
   * 50% of the vault) is the executor's: a bigger swap goes to the owner.
   */
  #rebalancePlan(facts: FactTable, rb: RebalanceEconomics, base: string): JobPlan {
    // DES-966: gain over not swapping above twice the cost, as sol/data's rebalance_economics judges it. No floor of
    // a share of the vault (unlike the LP move): the cost already holds the pool fee, so a swap must gain over 0.4%
    // of its own size, and a tiny swap is held by its tiny gain.
    const bar = 2 * rb.costUsd;
    const ids = [
      facts.add(`${base} share of the vault`, rb.solShare, "ratio", "rebalance_economics", "mainnet-data"),
      facts.add(`Target ${base} share`, rb.targetSolShare, "ratio", "rebalance_economics", "mainnet-data"),
      // The swap's size, not what it costs (DES-1028: Kit read "Rebalancing swap" as a cost).
      facts.add("Rebalance: amount to swap", rb.swapUsd, "usd", "rebalance_economics", "mainnet-data"),
      facts.add("Rebalance: gain over not swapping", rb.gainUsd, "usd", "rebalance_economics", "mainnet-data"),
      facts.add("Rebalance: cost of the swap", rb.costUsd, "usd", "rebalance_economics", "mainnet-data"),
      facts.add("Rebalance: bar to clear", bar, "usd", "rebalance_economics", "mainnet-data"),
    ];
    const go = rb.swapUsd > 0 && rb.gainUsd > bar;
    const holdReason = go
      ? "Kit skipped the swap"
      : rb.swapUsd > 0
        ? "The swap does not gain more than twice its cost over leaving the ratio"
        : rb.limitedByIdle
          ? `The vault is off its target ${base} share, but has no idle token to swap (the LP's are not swapped)`
          : `The vault is at its target ${base} share`;
    return {
      job: "rebalance",
      options: go ? ["swap"] : ["hold"],
      choices: { hold: { kind: "hold" }, swap: { kind: "swap", side: rb.side, amountUsd: rb.swapUsd } },
      close: rb.swapUsd > 0 && rb.gainUsd < 2 * bar,
      forced: false,
      facts: ids,
      holdReason,
      costOf: () => rb.costUsd,
    };
  }

  /** The paper short as the store keeps it; the LP moved since it was sized when its last range move is newer. */
  #hedgeInput(vault: VaultState): HedgeInput {
    const state = this.#o.store.hedge(vault.address);
    // The last range move, not the program's LP clock: a tier raise restarts that clock too.
    const moved = this.#o.store.lastMoveAt.get(vault.address) ?? null;
    return {
      shortSol: state.shortSol,
      targetRatio: state.targetRatio,
      on: state.on,
      tier: vault.tiers.hedge.tier,
      justMoved: moved !== null && (state.updatedAt === null || moved > state.updatedAt),
    };
  }

  #hedgePlan(facts: FactTable, vault: VaultState, hp: HedgePaper, risk: boolean): JobPlan {
    const state = this.#o.store.hedge(vault.address);
    const tier = vault.tiers.hedge.tier;
    const capShare = shareAt("hedge", tier);
    const ids = [
      facts.add("LP delta", hp.deltaSol, "sol", "hedge_paper", "paper"),
      facts.add("Paper short now", state.shortSol, "sol", "hedge_paper", "paper"),
      facts.add("Hedge target share of delta", state.targetRatio, "ratio", "hedge_paper", "paper"),
      facts.add("Hedge Tier cap share of delta", capShare, "ratio", "hedge_paper", "paper"),
      facts.add("Funding against the short, per day", hp.fundingAgainstDaily, "ratio", "hedge_paper", "mainnet-data"),
      facts.add("Swing change with the hedge, 24 h", hp.swingChange24h, "ratio", "hedge_paper", "paper"),
    ];
    const hold = (reason: string): JobPlan => ({
      job: "hedge",
      options: ["hold"],
      choices: { hold: { kind: "hold" } },
      close: true,
      forced: false,
      facts: ids,
      holdReason: reason,
    });
    if (!state.on || tier === 0) {
      const why = state.on
        ? "Hedge Tier 0: the short is scored as a shadow, not held"
        : "The owner turned the LP hedge off";
      if (state.shortSol < MIN_SOL) return hold(why);
      // A short is still held: close it. Reducing is allowed at any tier.
      ids.push(facts.add("Paper short after re-sizing", 0, "sol", "hedge_paper", "paper"));
      return {
        job: "hedge",
        options: ["hedge_resize"],
        choices: {
          hold: { kind: "hold" },
          hedge_resize: { kind: "hedge_resize", fromSol: state.shortSol, toSol: 0, trigger: "unwind" },
        },
        close: true,
        forced: false,
        facts: ids,
        holdReason: `${why}; Kit kept the paper short for now`,
      };
    }

    let ratio = state.targetRatio;
    let trigger: HedgeTrigger | null = null;
    const offTarget = (r: number) => {
      const want = r * hp.deltaSol;
      return want === 0 ? state.shortSol > 0 : Math.abs(state.shortSol - want) / want > HEDGE_DRIFT;
    };
    if (hp.outOfRange === "above") {
      ratio = 0;
      trigger = "out-of-range";
    } else if (hp.outOfRange === "below") {
      ratio = Math.max(state.targetRatio, capShare);
      trigger = "out-of-range";
    } else if (risk && capShare > state.targetRatio) {
      ratio = capShare;
      trigger = "risk-signal";
    } else if (hp.fundingAgainstDaily > FUNDING_AGAINST_DAILY) {
      ratio = state.targetRatio / 2;
      trigger = "funding";
    } else if (hp.justMoved) {
      trigger = "after-move";
    } else if (offTarget(ratio)) {
      trigger = "drift";
    }
    const toSol = floor4(ratio * hp.deltaSol);
    if (!trigger) return hold("The paper short is on its target");
    if (Math.abs(toSol - state.shortSol) < MIN_SOL) {
      // A trigger with the short already at the trigger's target (out of range above with no short, funding with the
      // short already halved, the risk cap already held, a range move that leaves the target where it was) is on target.
      if (!offTarget(ratio)) return hold("The paper short is on its target");
      // Off its target, but by less than the smallest re-size (DES-1035: a $2 vault's 0.0047 SOL target with no short
      // was said to be "on its target"). The target and the smallest re-size go in as facts, so the meeting record and a
      // chat answer about it can cite both.
      ids.push(
        facts.add("Paper short target", toSol, "sol", "hedge_paper", "paper"),
        facts.add("Smallest paper short re-size", MIN_SOL, "sol", "hedge_paper", "paper"),
      );
      return hold(
        state.shortSol === 0
          ? "The target short is under the smallest re-size, so no short is opened"
          : "The change to the target short is under the smallest re-size, so the paper short stays as it is",
      );
    }
    ids.push(facts.add("Paper short after re-sizing", toSol, "sol", "hedge_paper", "paper"));
    return {
      job: "hedge",
      options: ["hedge_resize"],
      choices: {
        hold: { kind: "hold" },
        hedge_resize: { kind: "hedge_resize", fromSol: state.shortSol, toSol, trigger },
      },
      close: true,
      forced: false,
      facts: ids,
      holdReason: "Kit kept the paper short as it is",
    };
  }

  /** `stakePoolSet`: the owner has picked the vault's stake pool (the program refuses stake and unstake without one). */
  #lstPlan(facts: FactTable, lst: LstEconomics, pool: number | null, stakePoolSet: boolean, out: boolean): JobPlan {
    const poolRatio = pool ?? 0;
    // The APY compounds; the daily rate that earns it is ln(1 + apy) / 365.
    const daily = lst.apy > 0 ? Math.log1p(lst.apy) / 365 : 0;
    const breakeven = daily > 0 ? lst.unstakeCost / daily : Number.POSITIVE_INFINITY;
    // The market ratio's 6-hour median under the pool's, with its on and off gaps (DES-1068); null without a pool ratio
    // or market points (then nothing new is staked, see below).
    const depeg = depegReading(lst.marketRatios, pool);
    const ids = [
      facts.add("Idle SOL", lst.idleSol, "sol", "vault_state", "devnet"),
      facts.add("JitoSOL held", lst.jitoSolHeld, "sol", "vault_state", "devnet"),
      facts.add("Staking yield, per year", lst.apy, "ratio", "lst_economics", "mainnet-data"),
      ...(pool !== null && pool > 0 ? [facts.add("JitoSOL pool ratio", pool, "multiple", "stake_pool", "devnet")] : []),
      facts.add(
        "Break-even idle days",
        Number.isFinite(breakeven) ? breakeven : 9999,
        "days",
        "lst_economics",
        "mainnet-data",
      ),
      // Tagged with the range model's stamp, not lst_economics': the estimate comes from the scoring tools (DES-964,
      // demo until then), even when the yield beside it is CoinGecko's.
      facts.add("Expected idle days", lst.expectedIdleDays, "days", "move_economics", "mainnet-data"),
      ...(depeg !== null
        ? [
            facts.add(
              `JitoSOL/SOL market vs pool, ${DEPEG_WINDOW_HOURS}-hour median`,
              -depeg.gap,
              "ratio",
              "lst_economics",
              "mainnet-data",
            ),
          ]
        : []),
    ];
    const plan = (
      options: string[],
      choices: Record<string, JobChoice>,
      holdReason: string,
      forced = false,
      ownerOnly?: JobPlan["ownerOnly"],
    ): JobPlan => ({
      job: "lst",
      options,
      choices: { hold: { kind: "hold" }, ...choices },
      close: true,
      forced,
      facts: ids,
      holdReason,
      ...(ownerOnly ? { ownerOnly } : {}),
      // Unstaking pays the pool's exit cost (a share of the SOL); staking in is free.
      costOf: (c, price) => (c.kind === "unstake" ? c.sol * lst.unstakeCost * price : 0),
    });
    const heldSol = lst.jitoSolHeld * (poolRatio > 0 ? poolRatio : (lst.marketRatios.at(-1)?.ratio ?? 0));
    // What the LP needs back, rounded down; under 0.0001 SOL there is nothing to unstake.
    const needSol = lst.needSol > 0 ? floor4(Math.min(lst.needSol, heldSol)) : 0;
    const unstakeNeed = () => plan(["unstake"], { unstake: { kind: "unstake", sol: needSol } }, "", true);
    // Without a stake pool the vault holds no JitoSOL and has nothing to stake into.
    if (!stakePoolSet) return plan(["hold"], {}, "No stake pool chosen for this vault yet: nothing to stake into");
    if (depeg === null) {
      // No pool ratio to compare with is not a depeg: nothing new is staked, and only the LP's need unstakes.
      if (needSol > 0) return unstakeNeed();
      return plan(["hold"], {}, "No stake pool ratio to check JitoSOL against yet: no new staking");
    }
    if (depeg.on) {
      const under = `JitoSOL's ${DEPEG_WINDOW_HOURS}-hour median trades under its pool ratio`;
      if (floor4(heldSol) <= 0) return plan(["hold"], {}, `${under}: no new staking`);
      return plan(["unstake"], { unstake: { kind: "unstake", sol: floor4(heldSol) } }, "", true, {
        reason: "Depeg",
        detail: `${under} (on from ${DEPEG_ON * 100}%, off under ${DEPEG_OFF * 100}%): the owner decides whether to unstake`,
      });
    }
    if (needSol > 0) return unstakeNeed();
    // Out of the pool (DES-991) the idle SOL is what going back in puts in: staked, it would not be there, and getting
    // it back pays the unstake cost. How long the vault stays out is not what the idle days measure (the last range).
    if (out) {
      return plan(["hold"], {}, "Out of the pool: the idle SOL waits to go back in, not staked");
    }
    if (lst.idleSol >= MIN_SOL && lst.expectedIdleDays > breakeven) {
      return plan(["stake"], { stake: { kind: "stake", sol: floor4(lst.idleSol) } }, "Kit kept the idle SOL as SOL");
    }
    return plan(["hold"], {}, "Idle SOL is not expected to sit long enough to beat the unstake cost");
  }

  async #act(
    meeting: string,
    vault: VaultState,
    plan: JobPlan,
    choice: JobChoice,
    nyx: JobDecision["nyx"],
    reference: { stale: boolean; quote: ReferenceQuote | null },
    lp: LpFacts,
    hp: HedgePaper,
  ): Promise<JobDecision> {
    const job = plan.job;
    const tier = vault.tiers[job].tier;
    const base = POLICIES[job].base === "lp-delta" ? hp.deltaSol : vault.valueUsd;
    // The chosen range: one of the scored rows, or a rehearsal's forced re-centered move.
    const moved =
      choice.kind === "move_range" || choice.kind === "close_range"
        ? (lp.rows.find((r) => r.c.id === choice.candidate)?.c ??
          (lp.rehearsal?.id === choice.candidate ? lp.rehearsal : undefined))
        : undefined;
    const costUsd =
      choice.kind === "move_range" || choice.kind === "close_range"
        ? (moved?.costUsd ?? 0)
        : (plan.costOf?.(choice, vault.price) ?? 0);
    const decision = (outcome: Outcome, sizeUsd: number, limitUsd: number): JobDecision => ({
      job,
      tier,
      options: [...plan.options],
      choice,
      sizeUsd,
      limitUsd,
      nyx,
      outcome,
      facts: plan.facts,
      ...(choice.kind === "hold" ? {} : { costUsd }),
      ...(moved?.movedUsd !== undefined ? { movedUsd: moved.movedUsd } : {}),
      ...(moved?.shiftWidths !== undefined ? { shiftWidths: moved.shiftWidths } : {}),
      ...(plan.forcedBy && choice.kind !== "hold" ? { forced: true, forcedReason: FORCED_REASON } : {}),
    });
    if (choice.kind === "hold") {
      const limit = shareAt(job, tier) * base;
      return decision(
        { status: "held", reason: plan.holdReason },
        0,
        POLICIES[job].base === "lp-delta" ? limit * vault.price : limit,
      );
    }
    let size: number;
    let narrowsWidth = false;
    let reducesOnly = false;
    let ownerOnly: { reason: OwnerOnlyReason; detail: string } | undefined;
    switch (choice.kind) {
      case "move_range": {
        size = moved?.swapUsd ?? Number.NaN;
        narrowsWidth = choice.widthChange;
        break;
      }
      case "close_range":
        // Nothing moves into the pool: the program checks the LP tier (1 or more) and its wait, not a size.
        size = 0;
        break;
      case "swap":
        size = choice.amountUsd;
        break;
      case "hedge_resize":
        size = choice.toSol;
        reducesOnly = choice.toSol < choice.fromSol;
        break;
      case "stake":
        size = choice.sol * vault.price;
        break;
      case "unstake":
        size = choice.sol * vault.price;
        reducesOnly = true;
        ownerOnly = plan.ownerOnly;
        break;
    }
    // Leaving the pool is the step away from the goal limit, not toward it: it goes alone like any tier-checked action.
    if (!ownerOnly && plan.goalOwner && !reducesOnly && choice.kind !== "close_range") ownerOnly = plan.goalOwner;
    const result = await this.#o.executor.act({
      vault: vault.address,
      meeting,
      job,
      choice,
      size,
      base,
      narrowsWidth,
      referenceStale: reference.stale,
      reference: reference.quote,
      reducesOnly,
      ...(ownerOnly ? { ownerOnly } : {}),
      ...(plan.forcedBy ? { forced: true as const } : {}),
    });
    const toUsd = (n: number) => (job === "hedge" ? n * vault.price : n);
    return decision(result.outcome, toUsd(size), toUsd(result.limit));
  }

  // ------------------------------------------------------------------------------------------------ models

  async #ask(
    vault: string,
    agent: AgentName,
    system: string,
    prompt: string,
    schema: Record<string, unknown>,
    facts: FactTable,
    perJob?: (answer: unknown) => Map<Job, string> | null,
  ): Promise<{ answer: unknown; turn: AgentTurn; jobTurns?: Map<Job, AgentTurn> } | null> {
    const requested = this.#models[agent];
    const who = `[council] ${vault.slice(0, 8)} ${agent} (${requested})`;
    let asked = prompt;
    // One more try when the model answered but the answer was rejected (a digit, an unknown id, a missing statement):
    // shown its statement and told why, so a meeting does not fall back to the rules over one word (DES-991). A call
    // that throws is not retried: the client already retries what is worth retrying.
    for (let attempt = 1; attempt <= 2; attempt++) {
      let answer: unknown;
      try {
        answer = await this.#o.model.complete({ agent, model: requested, system, prompt: asked, schema });
      } catch (err) {
        console.warn(`${who} did not answer: ${err instanceof Error ? err.message : err}`);
        return null;
      }
      const result = this.#turnOf(agent, requested, answer, facts, perJob);
      if (result.ok) return result.value;
      console.warn(`${who} answer rejected, try ${attempt} of 2: ${result.error}`);
      asked = [
        prompt,
        `Your last answer was rejected: ${result.error}. Answer again. Cite every number as {ID}; the only`,
        "digits you may write are Tier names and the time window in the label of a fact you cite.",
      ].join("\n\n");
    }
    return null;
  }

  #turnOf(
    agent: AgentName,
    requested: string,
    answer: unknown,
    facts: FactTable,
    perJob?: (answer: unknown) => Map<Job, string> | null,
  ):
    | { ok: true; value: { answer: unknown; turn: AgentTurn; jobTurns?: Map<Job, AgentTurn> } }
    | { ok: false; error: string } {
    const model = this.#o.model.answeredBy(requested);
    if (perJob) {
      const statements = perJob(answer);
      if (!statements) return { ok: false, error: "the answer has no statement for each job" };
      const jobTurns = new Map<Job, AgentTurn>();
      // Every rejected job at once, so one retry can fix them all.
      const rejected: string[] = [];
      for (const [job, template] of statements) {
        const filled = fillStatement(template, facts);
        if (filled.ok) jobTurns.set(job, { agent, job, text: filled.text, template, model });
        else rejected.push(`${job}: ${filled.error} in ${shown(template)}`);
      }
      if (rejected.length > 0) return { ok: false, error: rejected.join("; ") };
      const first = [...jobTurns.values()][0];
      if (!first) return { ok: false, error: "the answer has no statement" };
      return { ok: true, value: { answer, turn: first, jobTurns } };
    }
    const template = (answer as { statement?: unknown } | null)?.statement;
    if (typeof template !== "string") return { ok: false, error: "the answer has no statement" };
    const filled = fillStatement(template, facts);
    if (!filled.ok) return { ok: false, error: `${filled.error} in ${shown(template)}` };
    return { ok: true, value: { answer, turn: { agent, job: null, text: filled.text, template, model } } };
  }

  /**
   * For a vault on the mainnet replay (DES-1042): which inputs are replayed, so no agent calls them today's market.
   * The statements still cite facts and write no digits, so the replayed hour is the screen's to show, not theirs.
   */
  #replayLine(vault: VaultState): string[] {
    const r = this.#replays.get(vault.address);
    return r ? [replayPromptLine(r, "this meeting")] : [];
  }

  #lumenPrompt(vault: VaultState, wake: Wake, facts: FactTable): string {
    return [
      `Vault ${vault.name}, ${pairOf(vault).base}/${pairOf(vault).quote}. Woke on: ${(wake.details?.length ? wake.details : [wake.detail]).join("; ")}.`,
      positionClosed(vault)
        ? `Out of the pool, every token idle; the last range was ${vault.range.lower} to ${vault.range.upper}.`
        : `Range now ${vault.range.lower} to ${vault.range.upper}.`,
      ...this.#replayLine(vault),
      facts.render(),
      "What do you read, and is the LP option on the table (if any) worth taking now?",
    ].join("\n\n");
  }

  #nyxPrompt(vault: VaultState, plans: JobPlan[], facts: FactTable, checks: SafetyCheck[], risk: string[]): string {
    const lines = plans.map((p) => {
      const tier = vault.tiers[p.job].tier;
      return `- ${p.job} (Tier ${tier}): options ${p.options.join(", ")}`;
    });
    const failed = checks.filter((c) => !c.ok).map((c) => `FAILED ${c.name} ${c.subject}: ${c.detail}`);
    return [
      `Vault ${vault.name}, ${pairOf(vault).base}/${pairOf(vault).quote}. Jobs with an action on the table:`,
      ...lines,
      risk.length > 0 ? `An outside risk signal is on: ${risk.join("; ")}.` : "No outside risk signal.",
      ...failed,
      ...this.#replayLine(vault),
      facts.render(),
      "Give a verdict for each job.",
    ].join("\n");
  }

  #kitPrompt(
    vault: VaultState,
    plans: JobPlan[],
    verdicts: Map<Job, "pass" | "oppose">,
    lumen: string | null,
    facts: FactTable,
  ): string {
    return [
      lumen ? `Lumen said: ${lumen}` : "Lumen did not answer.",
      ...this.#replayLine(vault),
      ...plans.map(
        (p) => `- ${p.job}: options ${p.options.join(", ")}; Nyx ${verdicts.get(p.job) ?? "had nothing to check"}`,
      ),
      facts.render(),
      "Choose one option for each job and explain the meeting to the owner.",
    ].join("\n");
  }

  // ------------------------------------------------------------------------------------------------ finish

  /**
   * A meeting that holds a job no longer wants what an older request for that job asks: the request expires, so the
   * owner is not left a move the council has dropped to sign (a later move it wants asks again). Blocked meetings never
   * get here; a job waiting out its clock is not held, and one held because Kit did not answer was not decided, so
   * their requests stay. A rehearsal's forced request stays too: the formula never wanted that move, and the forced
   * choice is spent, so it would not come back. The owner's own tier raise from the chat (DES-1014) is no council
   * request, so a hold leaves it too.
   */
  #expireDropped(vault: string, meeting: string, decisions: readonly JobDecision[], undecided: ReadonlySet<Job>): void {
    for (const d of decisions) {
      if (d.choice.kind !== "hold" || d.outcome.status !== "held" || undecided.has(d.job)) continue;
      for (const s of this.#o.store.signatures) {
        if (
          s.vault === vault &&
          s.job === d.job &&
          s.status === "pending" &&
          s.meeting !== meeting &&
          !s.forced &&
          s.choice.kind !== "set_tier"
        ) {
          s.status = "expired";
        }
      }
    }
  }

  async #finish(m: {
    id: string;
    number: number;
    vault: VaultState;
    wake: Wake;
    startedAt: string;
    checks: SafetyCheck[];
    facts: FactTable;
    turns: AgentTurn[];
    decisions: JobDecision[];
    tierChanges: TierChange[];
    scored: readonly ScoredResult[];
    lvr24hUsd: number | null;
  }): Promise<MeetingRecord> {
    // Raises after the actions: the program raises only once a job's wait has passed and then starts the new tier's
    // wait, so a raise first would hold this meeting's action (DES-961). Read again for the actions' clocks.
    if (m.scored.length > 0) {
      try {
        const after = await this.#o.program.read(m.vault.address);
        m.tierChanges.push(...(await this.#o.scorer.apply(after, m.scored, { phase: "end" })));
      } catch (error) {
        // Not taken in: the next meeting raises from the same results.
        m.turns.push({
          agent: "nyx",
          job: null,
          text: `Tier raises wait for the next meeting: ${message(error)}`,
          template: "Tier raises wait for the next meeting",
          model: "rules",
        });
      }
    }
    const replay = this.#replayRead.has(m.vault.address) ? this.#replays.get(m.vault.address) : undefined;
    this.#replays.delete(m.vault.address);
    this.#replayRead.delete(m.vault.address);
    const record: MeetingRecord = {
      id: m.id,
      vault: m.vault.address,
      number: m.number,
      wake: m.wake,
      startedAt: m.startedAt,
      endedAt: this.#o.clock.now(),
      checks: m.checks,
      facts: m.facts.facts,
      turns: m.turns,
      decisions: m.decisions,
      tierChanges: m.tierChanges,
      state: {
        price: m.vault.price,
        valueUsd: m.vault.valueUsd,
        range: { ...m.vault.range },
        ...(positionClosed(m.vault) ? { positionOpen: false as const } : {}),
        holdings: { ...m.vault.holdings },
        targetSolShare: m.vault.targetSolShare,
        readAt: m.vault.readAt,
        feesUsd: m.vault.feesUsd,
        lvr24hUsd: m.lvr24hUsd,
        provider: m.vault.provider,
      },
      memo: null,
      ...(replay ? { marketReplay: replay } : {}),
    };
    const line = `${m.vault.name} meeting ${m.number} (${m.wake.reason}): ${m.decisions
      .map((d) => {
        const sig = d.outcome.status === "executed" && d.outcome.signature ? ` ${d.outcome.signature.slice(0, 8)}` : "";
        return `${d.job} ${d.choice.kind}${d.forced ? " forced" : ""} ${d.outcome.status}${sig}`;
      })
      .join(", ")}`;
    const memo = await this.#o.memo.write("meeting", m.vault.address, { ...record, memo: undefined }, line);
    record.memo = {
      seq: memo.seq,
      signature: memo.signature,
      explorer: memo.explorer,
      hash: memo.hash,
      at: memo.at,
      ...(memo.unconfirmed ? { unconfirmed: true as const } : {}),
    };
    this.#o.store.meetings.push(record);
    return record;
  }
}

// -------------------------------------------------------------------------------------------------- helpers

/** Data stamped as the vault read: what stands in for a tool a vault's pair does not use. */
function vaultStamped<T>(vault: VaultState, data: T): Sourced<T> {
  return {
    source: "devnet",
    provider: vault.provider,
    tool: "vault_state",
    fetchedAt: vault.readAt,
    cached: false,
    data,
  };
}

/** The LST numbers of a vault whose base token has no liquid staking token (DES-991): nothing to stake or unstake. */
function noLst(vault: VaultState): Sourced<LstEconomics> {
  return vaultStamped(vault, {
    idleSol: vault.holdings.idleSol,
    needSol: 0,
    jitoSolHeld: 0,
    apy: 0,
    unstakeCost: 0,
    expectedIdleDays: 0,
    marketRatios: [],
  });
}

/** The LST job of such a vault: it holds, and says why. */
function noLstPlan(holdReason: string): JobPlan {
  return {
    job: "lst",
    options: ["hold"],
    choices: { hold: { kind: "hold" } },
    close: false,
    forced: false,
    facts: [],
    holdReason,
  };
}

function blocked(job: Job, vault: VaultState, reason: string): JobDecision {
  return {
    job,
    tier: vault.tiers[job].tier,
    options: ["hold"],
    choice: { kind: "hold" },
    sizeUsd: 0,
    limitUsd: 0,
    nyx: "skip",
    outcome: { status: "blocked", reason },
    facts: [],
  };
}

/** A range candidate as Kit's choice: a move without a swap says so, so the adapter builds close -> open only. */
/** The LP job's choice for a candidate: leave the pool, or move (or reopen) the range. */
function lpChoice(c: RangeCandidate): JobChoice {
  return c.id === "exit" ? { kind: "close_range", candidate: "exit" } : moveChoice(c);
}

function moveChoice(c: RangeCandidate): Extract<JobChoice, { kind: "move_range" }> {
  return {
    kind: "move_range",
    candidate: c.id,
    lower: c.lower,
    upper: c.upper,
    widthChange: c.narrower,
    ...(c.swap === false ? { swap: false as const } : {}),
  };
}

function parseProposed(answer: unknown): string[] | null {
  const proposed = (answer as { proposed?: unknown } | null)?.proposed;
  if (!Array.isArray(proposed)) return null;
  return proposed.filter((p): p is string => p === "price" || p === "twap" || p === "reference");
}

function statementsOf(answer: unknown, jobs: Job[]): Map<Job, string> | null {
  if (!answer || typeof answer !== "object") return null;
  const out = new Map<Job, string>();
  for (const job of jobs) {
    const entry = (answer as Record<string, { statement?: unknown } | undefined>)[job];
    if (typeof entry?.statement !== "string") return null;
    out.set(job, entry.statement);
  }
  return out;
}

function verdictOf(answer: unknown, job: Job): "pass" | "oppose" | null {
  const verdict = (answer as Record<string, { verdict?: unknown } | undefined> | null)?.[job]?.verdict;
  return verdict === "pass" || verdict === "oppose" ? verdict : null;
}

function choicesOf(answer: unknown, plans: JobPlan[]): Map<Job, string> | null {
  const choices = (answer as { choices?: Record<string, unknown> } | null)?.choices;
  if (!choices || typeof choices !== "object") return null;
  const out = new Map<Job, string>();
  for (const plan of plans) {
    const pick = choices[plan.job];
    if (typeof pick !== "string" || !plan.options.includes(pick)) return null;
    out.set(plan.job, pick);
  }
  return out;
}

/**
 * Rounds down to 4 decimals: a size at a limit or a holding never rounds over it. The small epsilon keeps a value
 * like 0.3 (0.29999… in binary) from dropping a step.
 */
function floor4(n: number): number {
  return Math.floor(n * 10_000 + 1e-6) / 10_000;
}

/** A range move that went through and swapped back to the target ratio (not a move without a swap). */
function swapMoved(d: JobDecision): boolean {
  return d.choice.kind === "move_range" && d.choice.swap !== false && d.outcome.status === "executed";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "USDC", "USDC (devnet test token)", or the mint's short address for a token not in our table. */
function tokenLabel(t: TokenCheck): string {
  const name = t.symbol ?? `${t.mint.slice(0, 4)}…${t.mint.slice(-4)}`;
  return t.tag ? `${name} (${t.tag})` : name;
}

/** "7-day" once the average covers a week, "26-hour" before (sol/data averages what it has, 24 h at least). */
function averageWindow(hours: number): string {
  return hours >= 7 * 24 - 1 ? "7-day" : `${Math.round(hours)}-hour`;
}

/** A rejected statement as the log and the retry show it: whole up to the 600 characters a statement may have. */
function shown(template: string): string {
  return JSON.stringify(template.length > 600 ? `${template.slice(0, 600)}…` : template);
}
