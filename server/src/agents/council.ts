/**
 * The agent council (DES-819). When a vault wakes, three agents meet:
 *
 *   Lumen (analysis)  reads the pool once per snapshot (shared by every vault on that pool), proposes range centers,
 *                     then scores each candidate for this vault: in-range ratio, expected fees, LVR and move cost.
 *   Nyx (risk)        checks the reference price, cooldown, the move threshold and the tier limits, simulates the exact
 *                     move with eth_call, and pushes back.
 *   Kit (decision)    picks one option, writes the decision to the HCS log, then executes it or asks the owner to sign.
 *
 * Numbers come only from tools (see tools.ts); the models interpret and choose. Failed checks ("gates") are binding:
 * a "hold" gate keeps the range whatever the agents say, a "signature" gate sends the move to the owner instead of
 * the agent wallet.
 *
 * Outside the pool (DES-933): on Hedera Lumen also reads market signals outside the pool (`outside_signals`: perp
 * funding and open interest, the exchange price, scheduled releases). They are third-party data, so they reach the
 * models as facts only. While one is past its alert line the meeting is more careful, never less: the reference gap
 * allowed is halved, a move must gain `OUTSIDE_GAIN_BAR` times its threshold, and Kit always has hold to choose.
 */
import { randomUUID } from "node:crypto";
import {
  type AgentName,
  type AgentStatement,
  CANDIDATE_IDS,
  type CandidateId,
  type CandidateScore,
  type ChainKey,
  type CouncilDecision,
  type Fact,
  type Gate,
  type GoalRecord,
  type GoalRules,
  goalRules,
  type Hex,
  isTier,
  type MarketRead,
  type MeetingOutcome,
  type MeetingRecord,
  type PoolSnapshot,
  type PresetId,
  REFERENCE_MAX_DEVIATION,
  type SignatureRequestDraft,
  type TickRange,
  type ToolCallRecord,
  type WakeReason,
} from "@familiar/shared";
import { referenceToPoolPrice } from "../replayer/pool-math.ts";
import { routeMessage } from "./chat.ts";
import { formatValue, renderStatement, sourced, templateProblems } from "./facts.ts";
import { centeredRange, priceToTick } from "./math.ts";
import { type AgentModel, DEFAULT_MODELS, type ModelRequest, type ModelTask } from "./model.ts";
import type { CouncilPorts, PoolInfo } from "./ports.ts";
import { answerSystem, factsTable, SCHEMA, SYSTEM } from "./prompts.ts";
import { errorSummary } from "./revert.ts";
import {
  backtestRange,
  type CandidateEconomics,
  type CandidateRange,
  checkLimits,
  executeMove,
  type GoalCheck,
  goalCheck,
  HandoffRefused,
  HandoffUnknown,
  type LimitCheck,
  logDecision,
  lowerTier,
  type MarketStats,
  marketStats,
  moveEconomics,
  type OutsideCheck,
  outsideSignals,
  type PoolState,
  type PriceHistory,
  poolState,
  previewMove,
  priceHistory,
  quoteSlippage,
  type RangeBacktest,
  type ReferenceLimits,
  referencePrice,
  reply,
  requestSignature,
  type Simulation,
  type SlippageQuote,
  type SwapSizing,
  simulateMove,
  ToolSession,
  trackRecord,
} from "./tools.ts";

export interface CouncilOptions {
  ports: CouncilPorts;
  model: AgentModel;
  /** Model per agent; defaults to DEFAULT_MODELS. */
  models?: Partial<Record<AgentName, string>>;
  /** Unix ms. Cooldowns and the reference price age are measured against it. */
  now?: () => number;
  newId?: () => string;
  /** Scoring horizon in pool hours. Default 24. */
  horizonHours?: number;
  /** Hourly history Lumen reads. Default 168 (7 days). */
  historyHours?: number;
  reference?: Partial<ReferenceLimits>;
  /** Shared analyses kept in memory. Default 64. */
  cacheSize?: number;
}

export interface MeetingRequest {
  snapshot: PoolSnapshot;
  vault: Hex;
  wake: WakeReason;
  preset: PresetId;
  /** Range width the owner chose, in ticks (a multiple of the pool's tick spacing). Every move keeps it. */
  widthTicks: number;
  userMessage?: string | null;
  /**
   * The owner's goal for the vault (DES-932), or null without one. It only makes the meeting more careful: a higher bar
   * for a move, a hold from 80% of the loss limit, and a tie-break towards the token the owner wants.
   */
  goal?: GoalRecord | null;
  /** `MeetingRecord.wakeOn`: what woke it, in a few server-written words. */
  wakeOn?: string | null;
  /** `MeetingRecord.signals`: the extra wake signals on when it was called. */
  signals?: string[];
}

export interface ChatRequest {
  chain: ChainKey;
  vault: Hex;
  text: string;
  /**
   * The agent the owner addressed with "@" (the group chat). Only a question is answered by it, from the last meeting;
   * a message that acts or changes the tier is Kit's whoever it names. Default (and null): Kit.
   */
  to?: AgentName | null;
  /** What a meeting needs if the message asks to act; a message without it that asks to act is refused. */
  context?: Omit<MeetingRequest, "vault" | "wake" | "userMessage">;
}

export type ChatResult =
  | { kind: "action"; meeting: MeetingRecord }
  | { kind: "question" | "lower-tier" | "raise-tier" | "goal"; reply: AgentStatement; toolCalls: ToolCallRecord[] };

type MoveId = Exclude<CandidateId, "hold">;

interface SharedAnalysis {
  key: string;
  session: ToolSession;
  pool: PoolState;
  history: PriceHistory;
  market: MarketStats;
  /** What Lumen read outside the pool; null where the chain has none or the read failed. */
  outside: OutsideCheck | null;
  read: MarketRead;
  proposed: MoveId[];
  statement: AgentStatement;
}

const MARKET_READS: readonly MarketRead[] = ["trend-up", "trend-down", "spike", "range-bound", "unclear"];
const MOVE_IDS: readonly MoveId[] = ["spot", "twap", "reference"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sameRange = (a: TickRange, b: TickRange) => a.tickLower === b.tickLower && a.tickUpper === b.tickUpper;
const fmt = (f: Fact) => formatValue(f.value, f.unit);

export class Council {
  readonly #ports: CouncilPorts;
  readonly #model: AgentModel;
  readonly #models: Record<AgentName, string>;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #horizon: number;
  readonly #historyHours: number;
  readonly #referenceLimits: ReferenceLimits;
  readonly #cacheSize: number;
  readonly #analyses = new Map<string, Promise<SharedAnalysis>>();

  constructor(options: CouncilOptions) {
    this.#ports = options.ports;
    this.#model = options.model;
    this.#models = { ...DEFAULT_MODELS, ...options.models };
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomUUID;
    this.#horizon = options.horizonHours ?? 24;
    this.#historyHours = options.historyHours ?? 168;
    this.#referenceLimits = { maxDeviation: REFERENCE_MAX_DEVIATION, ...options.reference };
    this.#cacheSize = options.cacheSize ?? 64;
  }

  /** Lumen's pool-level analysis: runs once per pool and snapshot, and every vault on that pool reuses it. */
  #analysis(snapshot: PoolSnapshot): { analysis: Promise<SharedAnalysis>; reused: boolean } {
    const key = `${snapshot.chain}:${snapshot.poolId}:${snapshot.hash}`;
    const cached = this.#analyses.get(key);
    if (cached) return { analysis: cached, reused: true };
    const analysis = this.#analyze(key, snapshot);
    this.#analyses.set(key, analysis);
    analysis.catch(() => {
      if (this.#analyses.get(key) === analysis) this.#analyses.delete(key);
    });
    for (const old of this.#analyses.keys()) {
      if (this.#analyses.size <= this.#cacheSize) break;
      this.#analyses.delete(old);
    }
    return { analysis, reused: false };
  }

  async #analyze(key: string, snapshot: PoolSnapshot): Promise<SharedAnalysis> {
    const session = new ToolSession("A", "a");
    const lumen = session.hand("lumen");
    const pool = await poolState(lumen, this.#ports, snapshot);
    const history = await priceHistory(lumen, this.#ports, snapshot, pool.info.base, this.#historyHours);
    const market = await marketStats(lumen, snapshot, history);
    // A failed read is in the record as a failed call; the analysis goes on without it.
    const outside = await outsideSignals(lumen, this.#ports, pool).catch(() => null);
    const facts = session.book.facts;
    const centers = [
      `spot = {${pool.price.id}}`,
      history.twap24h ? `twap = {${history.twap24h.id}}` : "twap = unavailable (no history)",
      `reference = {${pool.snapshotReference.id}}`,
    ];
    const [base, quote] =
      pool.info.base === "currency0" ? [pool.info.symbol0, pool.info.symbol1] : [pool.info.symbol1, pool.info.symbol0];
    const prompt = [
      `Pool ${base}/${quote} on ${snapshot.chain}, snapshot taken ${snapshot.observedAt}. Prices are ${quote} per ${base}.`,
      `Possible range centers: ${centers.join(", ")}.`,
      outside ? outsideLine(outside) : "",
      factsTable(facts),
    ]
      .filter(Boolean)
      .join("\n\n");
    const { answer, statement } = await this.#ask("lumen", "analysis", SYSTEM.lumen, prompt, SCHEMA.lumen, facts, {
      parse: parseLumen,
      fallback: () => lumenFallback(pool, history, market),
    });
    const proposed = answer.proposed.filter((id) => id !== "twap" || history.twap24h !== null);
    return { key, session, pool, history, market, outside, read: answer.read, proposed, statement };
  }

  /** One meeting for one vault. Returns the full record (also saved and written to the HCS log). */
  async meet(request: MeetingRequest): Promise<MeetingRecord> {
    const { snapshot, wake } = request;
    const { chain, poolId } = snapshot;
    const vaultAddress = request.vault;
    const now = this.#now();
    const startedAt = new Date(now).toISOString();
    const meetingId = this.#newId();
    const ports = this.#ports;
    const H = this.#horizon;

    const shared = this.#analysis(snapshot);
    const analysis = await shared.analysis;
    const { pool, history, market } = analysis;
    // An outside signal past its alert line makes this meeting more careful (see the header); it never loosens a limit.
    const careful = analysis.outside?.bar ? { bar: analysis.outside.bar, alerts: analysis.outside.alerts } : null;
    const referenceLimits: ReferenceLimits = careful
      ? {
          ...this.#referenceLimits,
          maxDeviation: this.#referenceLimits.maxDeviation / 2,
          note: "halved while an outside signal is on",
        }
      : this.#referenceLimits;
    const vault = await ports.vaults.read(chain, vaultAddress);
    if (vault.poolId.toLowerCase() !== poolId.toLowerCase()) {
      throw new Error(`vault ${vaultAddress} is on pool ${vault.poolId}, not on the snapshot's pool ${poolId}`);
    }
    const width = request.widthTicks;
    if (!Number.isInteger(width) || width <= 0 || width % pool.info.tickSpacing !== 0) {
      throw new Error(`range width ${width} is not a positive multiple of the tick spacing ${pool.info.tickSpacing}`);
    }

    const session = new ToolSession("F", "c");
    const lumen = session.hand("lumen");
    const nyx = session.hand("nyx");
    const kit = session.hand("kit");

    // Candidates: hold, plus the owner's width centered where Lumen proposed. Same-range duplicates are dropped.
    const centers: Record<MoveId, Fact | null> = {
      spot: pool.price,
      twap: history.twap24h,
      reference: pool.snapshotReference,
    };
    const ranges: CandidateRange[] = [{ id: "hold", range: vault.range }];
    for (const id of analysis.proposed) {
      const center = centers[id];
      // No center, or a price of 0 (for example a reference that has not been posted yet): no candidate.
      if (!center || !(center.value > 0) || !Number.isFinite(center.value)) continue;
      // The centers are facts, quote per base; ticks are in the pool's unit.
      const tick = priceToTick(referenceToPoolPrice(center.value, pool.info.base), pool.info);
      const range = centeredRange(tick, width, pool.info.tickSpacing);
      if (ranges.some((r) => sameRange(r.range, range))) continue;
      ranges.push({ id, range });
    }
    const moves = ranges.filter((r) => r.id !== "hold");

    // Lumen scores every candidate for this vault.
    const backtests = new Map<CandidateId, RangeBacktest>();
    for (const c of ranges) backtests.set(c.id, await backtestRange(lumen, pool, history, market, c, H));
    const economics = new Map<CandidateId, CandidateEconomics>();
    const holdRange = ranges[0] as CandidateRange;
    const goalRecord = request.goal ?? null;
    const rules = goalRules(goalRecord?.goal ?? null);
    const multiple = rules.thresholdMultiple;
    const holdTest = need(backtests, "hold");
    const hold = await moveEconomics(lumen, ports, pool, market, vault, holdRange, holdTest, H, null, multiple);
    economics.set("hold", hold);
    for (const c of moves) {
      const e = await moveEconomics(lumen, ports, pool, market, vault, c, need(backtests, c.id), H, hold, multiple);
      economics.set(c.id, e);
    }

    // Facts a later tool replaces (an estimate by a quote, a planned swap by the trimmed one, a limit by the vault's
    // own). They stay in the record for the audit; the models see and cite only the final ones.
    const superseded = new Set<string>();
    const supersede = (facts: readonly (Fact | null)[]) => {
      for (const f of facts) if (f) superseded.add(f.id);
    };

    // Nyx checks.
    const gates: Gate[] = [];
    const reference = await referencePrice(nyx, ports, pool, this.#now, referenceLimits);
    gates.push(...reference.gates);
    const past = await trackRecord(nyx, ports, chain, vaultAddress);
    // The owner's goal: from 80% of its loss limit the whole vault holds (a vault-wide gate, like the reference).
    const goal = goalRecord ? await goalCheck(nyx, goalRecord, vault, pool, snapshot.hash, this.#now) : null;
    if (goal) gates.push(goal.gate);
    const limits = new Map<CandidateId, LimitCheck>();
    for (const c of moves) limits.set(c.id, await checkLimits(nyx, vault, c, need(economics, c.id), this.#now()));
    const firstCheck = limits.values().next().value;
    if (firstCheck) gates.push(firstCheck.cooldown);
    const vaultHold = () => gates.some((g) => g.candidate === null && g.effect === "hold" && !g.passed);

    // Nyx sizes each worthwhile swap with the vault's own check before anything is quoted, on the move bytes that are
    // simulated and sent later. A swap trimmed to the vault's rounding is priced again (and its limits checked again),
    // so the quote, the gates, the candidate table and the decision all describe the swap that is sent. A failed
    // preview leaves the swap as planned: the simulation below is the check that decides.
    const sizings = new Map<CandidateId, SwapSizing>();
    // The share limit the vault itself named in this meeting, when it differs from the state read at the start (its
    // tier changed in between). It is the vault's limit, so it holds for every candidate, not only the one previewed.
    let vaultLimit: { bps: number; fact: Fact } | undefined;
    const checkAgain = async (c: CandidateRange) => {
      const l = need(limits, c.id);
      supersede([l.share, l.shareLimit, l.shift, l.shiftLimit]);
      limits.set(c.id, await checkLimits(nyx, vault, c, need(economics, c.id), this.#now(), vaultLimit));
    };
    for (const c of moves) {
      const e = need(economics, c.id);
      if (vaultHold() || !(e.gainOverHold.value > e.threshold.value)) continue;
      const planned = { chain, vault: vaultAddress, from: vault.agent, to: c.range, swap: e.plan };
      const limitBps = vaultLimit?.bps ?? vault.limits.shareBps;
      const sizing = await previewMove(nyx, ports, pool.info, e, hold, planned, limitBps).catch(() => null);
      if (!sizing) continue;
      sizings.set(c.id, sizing);
      if (sizing.limit && sizing.limit.bps !== limitBps) vaultLimit = sizing.limit;
      if (sizing.economics) {
        supersede(economicsFacts(e));
        economics.set(c.id, sizing.economics);
        await checkAgain(c);
      }
    }
    if (vaultLimit) {
      for (const c of moves) if (need(limits, c.id).shareLimit !== vaultLimit.fact) await checkAgain(c);
    }

    const quotes = new Map<CandidateId, SlippageQuote>();
    const economicsGates = new Map<CandidateId, Gate>();
    for (const c of moves) {
      const e = need(economics, c.id);
      let gain = e.gainOverHold;
      let threshold = e.threshold;
      if (ports.quoter && !vaultHold() && gain.value > threshold.value) {
        const quote = await quoteSlippage(nyx, ports, pool, e).catch(() => null);
        if (quote) {
          quotes.set(c.id, quote);
          supersede([e.moveCost, e.score, e.gainOverHold, e.threshold]);
          gain = quote.gainOverHold;
          threshold = quote.threshold;
        } else {
          // The failed call stays in the record; the move keeps the estimated slippage but goes to the owner.
          gates.push({
            id: "simulation",
            candidate: c.id,
            passed: false,
            effect: "signature",
            reason: `The rebalancing swap for ${c.id} could not be quoted, so the agents will not send this move alone`,
            facts: [],
          });
        }
      }
      // The goal's calm pace is already in the threshold (`thresholdMultiple`); an outside signal raises it further.
      const bar = careful ? careful.bar.value : 1;
      const passed = gain.value > bar * threshold.value;
      const gate: Gate = careful
        ? {
            id: "economics",
            candidate: c.id,
            passed,
            effect: "hold",
            reason: passed
              ? `Moving to ${c.id} gains ${fmt(gain)} over holding, above ${fmt(careful.bar)} the ${fmt(threshold)} threshold while an outside signal is on`
              : `Moving to ${c.id} gains ${fmt(gain)} over holding, not above ${fmt(careful.bar)} the ${fmt(threshold)} threshold (an outside signal is on, so a move must clear a higher bar${multiple === 2 ? "" : `; the threshold is ${multiple} times the move cost by the owner's calm goal`})`,
            facts: [gain.id, threshold.id, careful.bar.id],
          }
        : {
            id: "economics",
            candidate: c.id,
            passed,
            effect: "hold",
            reason: passed
              ? `Moving to ${c.id} gains ${fmt(gain)} over holding, above the ${fmt(threshold)} threshold`
              : `Moving to ${c.id} gains ${fmt(gain)} over holding, not above the ${fmt(threshold)} threshold (the larger of ${multiple === 2 ? "twice" : `${multiple} times`} the move cost and 0.1% of the vault${multiple === 2 ? "" : ", by the owner's calm goal"})`,
            facts: [gain.id, threshold.id],
          };
      economicsGates.set(c.id, gate);
      gates.push(gate);
      gates.push(need(limits, c.id).gate);
    }

    const allowed = vaultHold() ? [] : moves.filter((c) => need(economicsGates, c.id).passed);
    const simulations = new Map<CandidateId, Simulation>();
    for (const c of allowed) {
      const intent = { chain, vault: vaultAddress, from: vault.agent, to: c.range, swap: need(economics, c.id).plan };
      // The bytes the vault's preview checked, when it answered.
      const sim = await simulateMove(nyx, ports, c.id, intent, sizings.get(c.id)?.move).catch(() => null);
      if (sim) {
        simulations.set(c.id, sim);
        gates.push(sim.gate);
      } else {
        // An RPC failure is not a revert: nothing is known about the move, so it is never sent without the owner.
        gates.push({
          id: "simulation",
          candidate: c.id,
          passed: false,
          effect: "signature",
          reason: `The move to ${c.id} could not be simulated (the RPC call failed), so the agents will not send it alone`,
          facts: [],
        });
      }
    }
    // The share is our estimate from the snapshot price. When the vault's own check accepted the move in simulation,
    // the estimate stays in the record but does not block the move; otherwise a failed estimate asks the owner.
    for (const c of moves) {
      const share = need(limits, c.id).shareGate;
      gates.push(
        !share.passed && simulations.get(c.id)?.ok
          ? {
              ...share,
              effect: "none",
              reason: `${share.reason}. The vault's own check accepted the move in simulation, so this estimate does not block it`,
            }
          : share,
      );
    }

    const sessionFacts = () => [...analysis.session.book.facts, ...session.book.facts];
    const factsNow = sessionFacts().filter((f) => !superseded.has(f.id));
    const candidateLines = ranges.map((c) => {
      const e = need(economics, c.id);
      const b = need(backtests, c.id);
      const q = quotes.get(c.id);
      const l = limits.get(c.id);
      const vaultShare = sizings.get(c.id)?.share;
      const parts = [
        `${c.id}: ticks ${c.range.tickLower}..${c.range.tickUpper}`,
        `price {${b.priceLower.id}}..{${b.priceUpper.id}}`,
        `in range {${b.inRange.id}}`,
        `fees {${e.expectedFees.id}}`,
        `LVR {${e.expectedLvr.id}}`,
        `move cost {${(q?.moveCost ?? e.moveCost).id}}`,
        `score {${(q?.score ?? e.score).id}}`,
      ];
      if (c.id !== "hold") {
        parts.push(`gain over hold {${(q?.gainOverHold ?? e.gainOverHold).id}}`);
        parts.push(`threshold {${(q?.threshold ?? e.threshold).id}}`);
        parts.push(`swap {${e.swapAmount.id}}`);
      }
      if (l) {
        parts.push(`share {${(vaultShare ?? l.share).id}}`);
        parts.push(`share limit {${l.shareLimit.id}}`);
      }
      return parts.join(", ");
    });
    const gateLines = gates.map(
      (g) =>
        `${g.passed ? "passed" : "FAILED"} ${g.id}${g.candidate ? ` (${g.candidate})` : ""}: ${g.reason}${g.passed ? "" : ` -> forces ${g.effect}`}`,
    );
    const context = [
      `Vault ${vaultAddress} on ${chain}, Tier ${vault.tier}, woken by: ${wake}.`,
      request.userMessage ? `The owner wrote: "${request.userMessage}"` : "",
      `Lumen (${analysis.read}): ${analysis.statement.text}`,
      careful
        ? `Outside signals on: ${careful.alerts.map((a) => `${a.id} {${a.fact}}`).join(", ")}. While one is on the council is more careful: the reference gap allowed is halved and a move must gain {${careful.bar.id}} its threshold.`
        : "",
      `Track record: {${past.count.id}} recent decisions scored${past.averageVsHold ? `, averaging {${past.averageVsHold.id}} vs holding` : ""}, {${past.worseThanHold.id}} worse than holding.`,
      goal ? goalLine(goal, rules, pool.info) : "",
      `Candidates:\n${candidateLines.join("\n")}`,
      `Checks:\n${gateLines.join("\n")}`,
      factsTable(factsNow),
    ]
      .filter(Boolean)
      .join("\n\n");

    // Nyx speaks. With nothing allowed to move, Nyx opposes whatever the model says.
    const nyxForced = allowed.length === 0;
    const nyxAnswer = await this.#ask("nyx", "risk", SYSTEM.nyx, context, SCHEMA.nyx, factsNow, {
      parse: parseNyx,
      fallback: () => nyxFallback(gates, factsNow),
    });
    const verdict = nyxForced ? "oppose" : nyxAnswer.answer.verdict;

    // Kit's options: allowed moves close to the best score, plus hold when the call is close and Nyx objects.
    const gainOf = (id: CandidateId) => quotes.get(id)?.gainOverHold ?? need(economics, id).gainOverHold;
    const thresholdOf = (id: CandidateId) => quotes.get(id)?.threshold ?? need(economics, id).threshold;
    const ranked = [...allowed].sort((a, b) => gainOf(b.id).value - gainOf(a.id).value);
    const best = ranked[0];
    let options: CandidateId[];
    if (!best) {
      options = ["hold"];
    } else {
      const bestGain = gainOf(best.id).value;
      const margin = thresholdOf(best.id).value;
      options = ranked.filter((c) => gainOf(c.id).value >= bestGain - margin).map((c) => c.id);
      // Close calls lean to the owner's end token: moves that buy it first, then those that swap nothing, then sells.
      const prefer = rules.prefer;
      if (prefer) {
        const lean = (id: CandidateId) => {
          const plan = need(economics, id).plan;
          if (BigInt(plan.amountIn) === 0n) return 0;
          return plan.zeroForOne === (prefer === "token1") ? 1 : -1;
        };
        options = [...options].sort((a, b) => lean(b) - lean(a));
      }
      if (verdict === "oppose" && bestGain <= 2 * margin) options.push("hold");
      // An outside signal on: holding is always an option.
      if (careful && !options.includes("hold")) options.push("hold");
    }
    const kitPrompt = [
      context,
      `Nyx (${verdict}): ${nyxAnswer.statement.text}`,
      `Your options: ${options.join(", ")}.`,
      careful ? "An outside signal is on: lean to hold unless a move clearly pays." : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const kitAnswer = await this.#ask(
      "kit",
      "decision",
      SYSTEM.kit,
      kitPrompt,
      kitSchema(options),
      factsNow,
      {
        parse: parseKit,
        fallback: () =>
          kitFallback(options[0] as CandidateId, gainOf, thresholdOf, ranked[0]?.id ?? bestMove(moves, economics)),
      },
      options,
    );
    const lookupFact = (id: string) => sessionFacts().find((f) => f.id === id);
    let choice = kitAnswer.answer.choice;
    let kitStatement = kitAnswer.statement;
    let override: string | null = null;
    if (!options.includes(choice)) {
      // Outside the options is never turned into a move: the safe answer is to hold.
      override = `Kit chose ${choice}, which was not an option; the council holds`;
      choice = "hold";
      const fb = kitFallback(choice, gainOf, thresholdOf, ranked[0]?.id ?? bestMove(moves, economics));
      kitStatement = { ...renderStatement("kit", "code", fb.statement, lookupFact), fallback: override };
    }

    // Last checks before a move could go out alone. The models took time: read the reference again (a Chainlink price
    // fresh at the start may be stale now, and the gap may have opened), and never send a move that was not simulated.
    const blocksChoice = (g: Gate) => !g.passed && (g.candidate === null || g.candidate === choice);
    // The reference the decision rests on: the re-check when there is one.
    let finalReference = reference;
    if (choice !== "hold" && !gates.some((g) => blocksChoice(g) && g.effect === "signature")) {
      if (!simulations.get(choice)?.ok) {
        gates.push({
          id: "simulation",
          candidate: choice,
          passed: false,
          effect: "signature",
          reason: `The move to ${choice} has no passing simulation, so the agents will not send it alone`,
          facts: [],
        });
      }
      const again = await referencePrice(nyx, ports, pool, this.#now, referenceLimits);
      finalReference = again;
      for (const g of again.gates) {
        if (!g.passed) gates.push({ ...g, reason: `Checked again before sending: ${g.reason}` });
      }
      if (again.gates.some((g) => !g.passed && g.effect === "hold")) {
        override = "The reference check right before sending failed, so the council holds";
        choice = "hold";
        const fb = kitFallback(choice, gainOf, thresholdOf, ranked[0]?.id ?? bestMove(moves, economics));
        kitStatement = { ...renderStatement("kit", "code", fb.statement, lookupFact), fallback: override };
      }
    }

    // The decision.
    const action = choice === "hold" ? "hold" : "move";
    const chosen = ranges.find((r) => r.id === choice) ?? holdRange;
    // A failed gate with effect "none" (an estimate the chain overruled) is kept in Nyx's gates but blocks nothing.
    const failed = gates.filter((g) => !g.passed && g.effect !== "none");
    const signatureGates =
      action === "move"
        ? failed.filter((g) => g.effect === "signature" && (g.candidate === null || g.candidate === choice))
        : [];
    const route = action === "hold" ? "none" : signatureGates.length > 0 ? "signature" : "execute";
    const pick = action === "move" ? choice : (ranked[0]?.id ?? bestMove(moves, economics));
    const chosenTest = need(backtests, choice);
    const decision: CouncilDecision = {
      version: 1,
      meetingId,
      chain,
      poolId,
      vault: vaultAddress,
      snapshotHash: snapshot.hash,
      wake,
      preset: request.preset,
      tier: vault.tier,
      action,
      route,
      candidate: choice,
      from: vault.range,
      to: action === "move" ? chosen.range : null,
      widthTicks: width,
      numbers: {
        inRangeRatio: sourced(chosenTest.inRange),
        feeMultiple: sourced(chosenTest.feeMultiple),
        moveAmount: action === "move" ? sourced(need(economics, choice).swapAmount) : null,
        limit: action === "move" ? sourced(need(limits, choice).shareLimit) : null,
        scoreGain: pick ? sourced(gainOf(pick)) : null,
        threshold: pick ? sourced(thresholdOf(pick)) : null,
      },
      reasons: { lumen: analysis.statement.text, nyx: nyxAnswer.statement.text, kit: kitStatement.text },
      blocks: action === "hold" ? failed : failed.filter((g) => g.candidate === null || g.candidate === choice),
      revert: action === "move" ? (simulations.get(choice)?.revert ?? null) : null,
      decidedAt: new Date(this.#now()).toISOString(),
    };

    const candidates: CandidateScore[] = ranges.map((c) => {
      const b = need(backtests, c.id);
      const e = need(economics, c.id);
      return {
        id: c.id,
        range: c.range,
        priceLower: sourced(b.priceLower),
        priceUpper: sourced(b.priceUpper),
        inRangeRatio: sourced(b.inRange),
        feeMultiple: sourced(b.feeMultiple),
        expectedFees: sourced(e.expectedFees),
        expectedLvr: sourced(e.expectedLvr),
        moveCost: sourced(quotes.get(c.id)?.moveCost ?? e.moveCost),
        score: sourced(quotes.get(c.id)?.score ?? e.score),
        swapAmount: sourced(e.swapAmount),
        gainOverHold: sourced(gainOf(c.id)),
        threshold: sourced(thresholdOf(c.id)),
      };
    });

    // Kit acts first and then writes the record to HCS, so the public log says what actually happened. A failed side
    // effect stays in the record: the tool call has ok: false and `outcome` says what it means.
    let outcome: MeetingOutcome = "held";
    if (action === "move") {
      const sim = simulations.get(choice);
      let askOwner = !(route === "execute" && sim?.ok);
      if (!askOwner && sim) {
        // The same prepared transaction Nyx simulated, never sent after the re-checked reference expires.
        const notAfter = finalReference.validUntil === null ? null : new Date(finalReference.validUntil).toISOString();
        let overLimit: string | null = null;
        const handed = await executeMove(kit, ports, decision, sim.move, { notAfter }, this.#now).then(
          (): MeetingOutcome | "expired" | "over-limit" => "handed-over",
          (error: unknown): MeetingOutcome | "expired" | "over-limit" => {
            if (error instanceof HandoffRefused && error.expired) return "expired";
            if (error instanceof HandoffRefused && error.limit !== null) {
              overLimit = error.limit;
              return "over-limit";
            }
            return error instanceof HandoffUnknown ? "handoff-unknown" : "not-sent";
          },
        );
        if (handed === "over-limit") {
          // The executor read the vault again right before sending and its limits no longer let the agent send the
          // move alone (the owner lowered the tier, or another move started the cooldown): nothing was sent, and the
          // move goes to the owner with the executor's reason.
          const limit: Gate = {
            id: "limits",
            candidate: choice,
            passed: false,
            effect: "signature",
            reason: `Checked again by the executor right before sending: ${overLimit}`,
            facts: [],
          };
          // It takes the place of the limit checks that passed for this candidate on the earlier read (range and share),
          // so no gate in the record still says the move is within the limits.
          const stale = (g: Gate) => g.id === "limits" && g.candidate === choice && g.passed;
          const at = gates.findIndex(stale);
          const kept = gates.filter((g) => !stale(g));
          kept.splice(at >= 0 ? at : kept.length, 0, limit);
          gates.splice(0, gates.length, ...kept);
          signatureGates.push(limit);
          decision.route = "signature";
          decision.blocks = [...decision.blocks, limit];
          askOwner = true;
        } else if (handed === "expired") {
          // The reference ran out between the last check and the sending (refused here or by the executor): nothing
          // was sent, and the record, the card and the HCS log all say the move went to the owner.
          const expired: Gate = {
            id: "reference-missing",
            candidate: null,
            passed: false,
            effect: "signature",
            reason: `Checked again at the hand-off: the reference price expired at ${notAfter}, before the move was sent, so the agents will not send it alone`,
            facts: [],
          };
          gates.push(expired);
          signatureGates.push(expired);
          decision.route = "signature";
          decision.blocks = [...decision.blocks, expired];
          askOwner = true;
        } else {
          outcome = handed;
        }
      }
      if (askOwner) {
        // The chain's own revert reason comes first and replaces our limit check, which says the same thing.
        const ordered = sim?.revert
          ? [sim.gate, ...signatureGates.filter((g) => g !== sim.gate && g.id !== "limits")]
          : signatureGates;
        const draft: SignatureRequestDraft = {
          kind: "move",
          meetingId,
          chain,
          vault: vaultAddress,
          to: chosen.range,
          toTier: null,
          // The swap the council priced for this range, so the owner signs the same move.
          swap: sim?.move.intent.swap ?? economics.get(choice)?.plan ?? null,
          reasons: ordered.map((g) => g.reason),
          revert: sim?.revert ?? null,
        };
        outcome = await requestSignature(kit, ports, draft).then(
          (): MeetingOutcome => "signature-requested",
          (): MeetingOutcome => "signature-failed",
        );
      }
    }

    const meeting: MeetingRecord = {
      id: meetingId,
      chain,
      poolId,
      vault: vaultAddress,
      snapshotHash: snapshot.hash,
      wake,
      ...(request.wakeOn ? { wakeOn: request.wakeOn } : {}),
      ...(request.signals?.length ? { signals: request.signals } : {}),
      startedAt,
      userMessage: request.userMessage ?? null,
      analysis: {
        key: analysis.key,
        read: analysis.read,
        proposed: analysis.proposed,
        statement: analysis.statement,
        reused: shared.reused,
      },
      statements: [analysis.statement, nyxAnswer.statement, kitStatement],
      nyx: { verdict, gates },
      kit: { choice, options, override },
      candidates,
      reference: {
        source: finalReference.quote?.source ?? snapshot.reference.source,
        price: finalReference.price ? sourced(finalReference.price) : null,
        deviation: finalReference.deviation ? sourced(finalReference.deviation) : null,
        age: finalReference.ageSec ? sourced(finalReference.ageSec) : null,
      },
      outside: analysis.outside?.read ?? null,
      toolCalls: [...analysis.session.calls, ...session.calls],
      facts: sessionFacts(),
      superseded: [...superseded],
      decision,
      outcome,
      ...(goalRecord && goal ? { goal: { goal: goalRecord.goal, status: goal.status, widen: goal.widen } } : {}),
    };

    await logDecision(
      kit,
      ports,
      this.#publicCopy(
        meeting,
        request.userMessage ?? null,
        nyxForced ? (moves.length === 0 ? "no-move" : "blocked") : null,
        () => kitFallback(choice, gainOf, thresholdOf, ranked[0]?.id ?? bestMove(moves, economics)),
      ),
    ).catch(() => null);
    if (wake === "user-request") {
      await reply(kit, ports, chain, vaultAddress, `${kitStatement.text} ${OUTCOME_TEXT[outcome]}`).catch(() => null);
    }

    meeting.toolCalls = [...analysis.session.calls, ...session.calls];
    meeting.facts = sessionFacts();
    await ports.meetings.save(meeting);
    return meeting;
  }

  /**
   * An owner's chat message. Questions are answered by Kit alone from the last meeting; "move now" opens a meeting;
   * "lower my tier" goes to the scorer without a meeting; "raise my tier" becomes a signature request. A question
   * addressed to Lumen or Nyx (`to`) is answered by that agent instead of Kit; the other two stay quiet.
   */
  async handleMessage(request: ChatRequest): Promise<ChatResult> {
    const { chain, vault, text } = request;
    const to: AgentName = request.to ?? "kit";
    const route = routeMessage(text);
    if (route.kind === "action") {
      const { context } = request;
      if (!context) throw new Error("a request to act needs the meeting context (pool snapshot, preset, width)");
      if (context.snapshot.chain !== chain) {
        throw new Error(`the chat is on ${chain} but the meeting context is a ${context.snapshot.chain} snapshot`);
      }
      const meeting = await this.meet({
        ...context,
        vault,
        wake: "user-request",
        wakeOn: "you asked",
        userMessage: text,
      });
      return { kind: "action", meeting };
    }
    const session = new ToolSession("Q", "q");
    const kit = session.hand("kit");
    const say = async (template: string, agent: AgentName = "kit"): Promise<AgentStatement> => {
      const statement = renderStatement(agent, "code", template, () => undefined);
      await reply(kit, this.#ports, chain, vault, statement.text, agent);
      return statement;
    };

    if (route.kind === "question") {
      const latest = await this.#ports.meetings.latest(chain, vault);
      if (!latest) {
        return {
          kind: "question",
          reply: await say(
            `No meeting has run for this vault yet, so there is nothing to answer from. Say "Move now" to have the council meet now.`,
            to,
          ),
          toolCalls: session.calls,
        };
      }
      // Only the meeting's final numbers: what a later tool replaced is not quoted back to the owner.
      const replaced = new Set(latest.superseded);
      const facts = latest.facts.filter((f) => !replaced.has(f.id));
      const d = latest.decision;
      const outcome = meetingOutcome(latest);
      const n = d.numbers;
      const numbers = [
        n.scoreGain ? `gain over hold {${n.scoreGain.fact}}` : "",
        n.threshold ? `threshold {${n.threshold.fact}}` : "",
        n.moveAmount ? `swap {${n.moveAmount.fact}}` : "",
        n.limit ? `share limit {${n.limit.fact}}` : "",
        n.inRangeRatio ? `in range {${n.inRangeRatio.fact}}` : "",
      ].filter(Boolean);
      const prompt = [
        // As a JSON string, so the owner's quotes and line breaks cannot end the quote and read as the prompt's own text.
        `The owner asked${to === "kit" ? "" : ` you (${to})`}: ${JSON.stringify(text)}`,
        `Last meeting ${latest.id} (${latest.startedAt}, woken by ${latest.wake}): ${d.action}${d.action === "move" ? ` to ${d.candidate}, routed to ${d.route}` : ""}.`,
        `The decision's numbers: ${numbers.join(", ")}.`,
        `What happened after the decision: ${outcome}`,
        ...latest.statements.map((s) => `${s.agent}: ${s.text}`),
        ...(to === "nyx" ? [`Your verdict in that meeting: ${latest.nyx.verdict}.`] : []),
        ...(to === "lumen"
          ? [
              `Your read of the market: ${latest.analysis.read}; you proposed ${latest.analysis.proposed.join(", ") || "no move"}.`,
            ]
          : []),
        ...d.blocks.map((g) => `Check failed (${g.id}): ${g.reason}`),
        factsTable(facts),
      ].join("\n\n");
      const { statement } = await this.#ask(to, "answer", answerSystem(to), prompt, SCHEMA.answer, facts, {
        parse: parseAnswer,
        fallback: () => ({ statement: `I could not answer that from the last meeting's numbers. ${outcome}` }),
      });
      await reply(kit, this.#ports, chain, vault, statement.text, to);
      return { kind: "question", reply: statement, toolCalls: session.calls };
    }

    if (route.kind === "goal") {
      // A goal is set only from the owner's card (POST /goal); the chat route offers the card itself. Here, nothing changes.
      return {
        kind: "goal",
        reply: await say("A goal changes only from the goal card, so nothing changed from this message."),
        toolCalls: session.calls,
      };
    }

    const state = await this.#ports.vaults.read(chain, vault);
    if (route.kind === "lower-tier") {
      const target = route.toTier ?? state.tier - 1;
      if (!isTier(target) || target >= state.tier) {
        const why =
          state.tier === 0
            ? "The vault is already at Tier 0, so every move already needs your signature."
            : `Tier ${target} is not below the current Tier ${state.tier}.`;
        return { kind: "lower-tier", reply: await say(why), toolCalls: session.calls };
      }
      await lowerTier(kit, this.#ports, chain, vault, state.tier, target, text);
      const done = await say(
        `Lowered from Tier ${state.tier} to Tier ${target}. The agents will move less on their own.`,
      );
      return { kind: "lower-tier", reply: done, toolCalls: session.calls };
    }

    const target = route.toTier ?? state.tier + 1;
    if (!isTier(target) || target <= state.tier) {
      const why =
        state.tier === 3
          ? "The vault is already at Tier 3."
          : `Tier ${target} is not above the current Tier ${state.tier}.`;
      return { kind: "raise-tier", reply: await say(why), toolCalls: session.calls };
    }
    await requestSignature(kit, this.#ports, {
      kind: "raise-tier",
      meetingId: null,
      chain,
      vault,
      to: null,
      toTier: target,
      swap: null,
      reasons: [`The owner asked to raise the vault from Tier ${state.tier} to Tier ${target}`],
      revert: null,
    });
    const sent = await say(
      `Raising to Tier ${target} gives the agents more room, so it needs your signature. I sent the request.`,
    );
    return { kind: "raise-tier", reply: sent, toolCalls: session.calls };
  }

  /**
   * The copy written to HCS, which is public and permanent. The owner's chat text never goes there. When there was
   * one, Nyx and Kit read it, so their own words stay in the private meeting store and the public copy carries
   * statements written in code from the same tool facts.
   */
  #publicCopy(
    meeting: MeetingRecord,
    userMessage: string | null,
    nyxForced: NyxForced,
    kit: () => { statement: string },
  ): MeetingRecord {
    if (!userMessage) return { ...meeting, userMessage: null };
    const lookup = (id: string) => meeting.facts.find((f) => f.id === id);
    const note = "public copy: written in code, because this agent read the owner's chat message";
    // The verdict stays as recorded (it shaped Kit's options and is scored); the words say the same thing.
    const said = nyxPublicStatement(meeting.nyx.verdict, nyxForced);
    const nyx = { ...renderStatement("nyx", "code", said, lookup), fallback: note };
    const kitSays = { ...renderStatement("kit", "code", kit().statement, lookup), fallback: note };
    const [lumen] = meeting.statements;
    return {
      ...meeting,
      userMessage: null,
      statements: lumen ? [lumen, nyx, kitSays] : [nyx, kitSays],
      decision: { ...meeting.decision, reasons: { ...meeting.decision.reasons, nyx: nyx.text, kit: kitSays.text } },
    };
  }

  /**
   * Ask one agent's model. The answer must parse and its statement may only cite known facts; one retry with the
   * problem spelled out, then a code-written answer (marked `fallback`).
   */
  async #ask<T extends { statement: string }>(
    agent: AgentName,
    task: ModelTask,
    system: string,
    prompt: string,
    schema: Record<string, unknown>,
    facts: readonly Fact[],
    handlers: { parse: (raw: unknown) => T | string; fallback: () => T },
    options?: readonly string[],
  ): Promise<{ answer: T; statement: AgentStatement }> {
    const model = this.#models[agent];
    const lookup = (id: string) => facts.find((f) => f.id === id);
    let request: ModelRequest = { agent, task, model, system, prompt, schema, facts, ...(options ? { options } : {}) };
    let problem = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      let raw: unknown;
      try {
        raw = await this.#model.complete(request);
      } catch (error) {
        problem = `model error: ${errorSummary(error)}`;
        break;
      }
      const parsed = handlers.parse(raw);
      if (typeof parsed === "string") {
        problem = parsed;
      } else {
        const problems = templateProblems(parsed.statement, lookup);
        if (problems.length === 0)
          return { answer: parsed, statement: renderStatement(agent, model, parsed.statement, lookup) };
        problem = problems.join("; ");
      }
      request = { ...request, prompt: `${prompt}\n\nYour previous answer was rejected: ${problem}. Answer again.` };
    }
    const answer = handlers.fallback();
    return { answer, statement: { ...renderStatement(agent, "code", answer.statement, lookup), fallback: problem } };
  }
}

/** What happened after a meeting's decision, in words for the owner. */
const OUTCOME_TEXT: Record<MeetingOutcome, string> = {
  held: "The council held the range; nothing was sent.",
  "handed-over": "The council handed the move to the executor; nothing here confirms it on chain yet.",
  "handoff-unknown":
    "The council handed the move to the executor, but the hand-off failed and the executor could not confirm whether it took the move. Check the vault before asking for another move.",
  "not-sent": "The council decided to move, but the executor did not take the move, so nothing was sent.",
  "signature-requested": "The council asked for your signature; nothing moves until you sign.",
  "signature-failed":
    "The council wanted to move with your signature, but the signature request failed, so nothing was sent.",
};

/**
 * What actually happened after a meeting's decision. A move decision is not a move: it may wait for a signature, or
 * the hand-off may have failed. Whether a sent move confirmed on chain is the executor's to report (T8), so this says
 * "handed to the executor", not "moved".
 */
export function meetingOutcome(record: MeetingRecord): string {
  return OUTCOME_TEXT[record.outcome];
}

/** The facts a candidate's pricing states; a re-pricing replaces them all. */
function economicsFacts(e: CandidateEconomics): Fact[] {
  return [
    e.vaultValue,
    e.expectedFees,
    e.expectedLvr,
    e.moveCost,
    e.score,
    e.swapAmount,
    e.gainOverHold,
    e.threshold,
    e.exitHours,
  ];
}

/** The owner's goal as the agents read it: the loss limit and where the vault is against it, cited by fact id. */
function goalLine(goal: GoalCheck, rules: GoalRules, info: PoolInfo): string {
  const where = goal.loss && goal.used ? ` Now {${goal.loss.id}} behind holding, {${goal.used.id}} of the limit.` : "";
  const prefer =
    rules.prefer === null
      ? ""
      : ` When options are close, prefer ending with more ${rules.prefer === "token0" ? info.symbol0 : info.symbol1}.`;
  return `The owner's goal: stay within {${goal.limit.id}} of just holding (the agents hold from 80% of it).${where} A move must gain ${rules.thresholdMultiple}x its cost over holding.${prefer}`;
}

function need<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`missing ${String(key)}`);
  return value;
}

function bestMove(moves: CandidateRange[], economics: Map<CandidateId, CandidateEconomics>): CandidateId | null {
  let best: CandidateId | null = null;
  let score = Number.NEGATIVE_INFINITY;
  for (const c of moves) {
    const s = need(economics, c.id).score.value;
    if (s > score) {
      score = s;
      best = c.id;
    }
  }
  return best;
}

function parseLumen(raw: unknown): { read: MarketRead; proposed: MoveId[]; statement: string } | string {
  if (!isObject(raw)) return "answer is not an object";
  const { read, proposed, statement } = raw;
  if (!MARKET_READS.includes(read as MarketRead)) return `read must be one of ${MARKET_READS.join(", ")}`;
  if (!Array.isArray(proposed) || !proposed.every((p) => MOVE_IDS.includes(p as MoveId))) {
    return `proposed must list centers from ${MOVE_IDS.join(", ")}`;
  }
  if (typeof statement !== "string" || statement.trim() === "") return "statement is empty";
  return { read: read as MarketRead, proposed: [...new Set(proposed as MoveId[])], statement };
}

function parseNyx(raw: unknown): { verdict: "pass" | "oppose"; statement: string } | string {
  if (!isObject(raw)) return "answer is not an object";
  const { verdict, statement } = raw;
  if (verdict !== "pass" && verdict !== "oppose") return "verdict must be pass or oppose";
  if (typeof statement !== "string" || statement.trim() === "") return "statement is empty";
  return { verdict, statement };
}

function parseKit(raw: unknown): { choice: CandidateId; statement: string } | string {
  if (!isObject(raw)) return "answer is not an object";
  const { choice, statement } = raw;
  if (!CANDIDATE_IDS.includes(choice as CandidateId)) return `choice must be one of ${CANDIDATE_IDS.join(", ")}`;
  if (typeof statement !== "string" || statement.trim() === "") return "statement is empty";
  return { choice: choice as CandidateId, statement };
}

function parseAnswer(raw: unknown): { statement: string } | string {
  if (!isObject(raw) || typeof raw.reply !== "string" || raw.reply.trim() === "") return "reply is empty";
  return { statement: raw.reply };
}

/** Code-written analysis when the model fails: a plain read of the numbers, every center proposed. */
function lumenFallback(
  pool: PoolState,
  history: PriceHistory,
  market: MarketStats,
): { read: MarketRead; proposed: MoveId[]; statement: string } {
  const change = history.change24h?.value ?? 0;
  const lastMove = market.lastHourMove?.value ?? 0;
  const read: MarketRead =
    Math.abs(lastMove) > 3 * market.hourlyVol.value
      ? "spike"
      : change > market.dailyVol.value
        ? "trend-up"
        : change < -market.dailyVol.value
          ? "trend-down"
          : "range-bound";
  const parts = [`The pool trades at {${pool.price.id}} with daily volatility {${market.dailyVol.id}}`];
  if (history.change24h) parts.push(`it moved {${history.change24h.id}} over the last day`);
  return {
    read,
    proposed: history.twap24h ? ["spot", "twap", "reference"] : ["spot", "reference"],
    statement: `${parts.join("; ")}. Scoring ranges centered on spot, TWAP and the reference.`,
  };
}

function nyxFallback(gates: Gate[], facts: readonly Fact[]): { verdict: "pass" | "oppose"; statement: string } {
  const failed = gates.filter((g) => !g.passed);
  if (failed.length === 0) return { verdict: "pass", statement: "All checks passed; I have no objection." };
  const cite = (g: Gate) => {
    const first = g.facts.find((id) => facts.some((f) => f.id === id));
    const name = `${g.id.replace("-", " ")}${g.candidate ? ` for ${g.candidate}` : ""}`;
    return first ? `${name} ({${first}})` : name;
  };
  return { verdict: "oppose", statement: `I object: these checks failed: ${failed.map(cite).join(", ")}.` };
}

/**
 * Why code set Nyx's verdict to oppose, whatever the model said: no candidate range differs from the current one, or
 * none that does was allowed (a vault-wide hold, or none passing its economics). Null when the verdict is the model's.
 */
type NyxForced = "no-move" | "blocked" | null;

/**
 * Nyx's words in the public copy when Nyx read the owner's message. Its own words stay private, so these say only its
 * verdict, which the copy keeps: an objection never reads as a pass, or a pass as an objection. The checks are in the
 * record beside them.
 */
function nyxPublicStatement(verdict: "pass" | "oppose", forced: NyxForced): string {
  const stance =
    forced === "no-move"
      ? "I oppose: there is no other range to move to."
      : forced === "blocked"
        ? "I oppose: there is no move the checks allow."
        : verdict === "oppose"
          ? "I oppose."
          : "I have no objection.";
  return `${stance} My own words stay private because I read the owner's message.`;
}

/**
 * Lumen's line on the outside signals: which ones are past their alert line, cited by fact. The values are in the
 * facts table; outside data never reaches a prompt as text.
 */
function outsideLine(outside: OutsideCheck): string {
  const on = outside.alerts.map((a) => `${a.id} {${a.fact}}`);
  const failed = outside.read.failed.length ? ` Not read this time: ${outside.read.failed.join(", ")}.` : "";
  return `Outside the pool (third-party market data, as facts only): ${on.length ? `past the alert line: ${on.join(", ")}.` : "nothing past its alert line."}${failed}`;
}

/** Kit's output schema with the choice limited to this meeting's options. */
function kitSchema(options: readonly CandidateId[]): Record<string, unknown> {
  return {
    ...SCHEMA.kit,
    properties: { ...SCHEMA.kit.properties, choice: { type: "string", enum: [...options] } },
  };
}

function kitFallback(
  choice: CandidateId,
  gainOf: (id: CandidateId) => Fact,
  thresholdOf: (id: CandidateId) => Fact,
  best: CandidateId | null,
): { choice: CandidateId; statement: string } {
  if (choice !== "hold") {
    return {
      choice,
      statement: `Moving to ${choice}: it gains {${gainOf(choice).id}} over holding, above the {${thresholdOf(choice).id}} threshold.`,
    };
  }
  if (!best) return { choice, statement: "Holding: no move was proposed." };
  return {
    choice,
    statement: `Holding: the best move (${best}) gains {${gainOf(best).id}} over holding against a {${thresholdOf(best).id}} threshold, or a check blocked it.`,
  };
}
