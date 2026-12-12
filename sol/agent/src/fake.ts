/**
 * In-memory stand-ins for the parts that are not in the repository yet: the vault program client (DES-961) and the
 * CoinGecko data layer (DES-963/964). They start from the SPEC's demo vault (SOL/USDC, meeting #14) so the API serves
 * the same numbers as the screens. The fake program checks the same tier limits the real one will.
 */
import type { RatioPoint } from "./depeg.ts";
import { checkLimits, defaultReadyAt } from "./jobs.ts";
import type { ModelRequest } from "./model.ts";
import { ScriptedModel } from "./model.ts";
import type {
  Clock,
  HedgeInput,
  HedgePaper,
  LstEconomics,
  MarketData,
  OutsideSignals,
  PreparedTx,
  ProgramAction,
  RangeCandidate,
  RebalanceEconomics,
  ReferenceQuote,
  SignalFeed,
  SimulationResult,
  Sourced,
  StakePool,
  TokenCheck,
  VaultProgram,
  VaultState,
  VaultTokenSafety,
} from "./ports.ts";
import { hasRange, positionClosed } from "./ports.ts";
import { positionOf, reopenFromIdle, shiftWidths } from "./scoring.ts";
import type { Job, ScoredResult, Source } from "./types.ts";

export const DEMO_VAULT = "FaMiLiAr1SoLUsDcVau1tPDA111111111111111111";
const DEMO_MINTS = {
  sol: "So11111111111111111111111111111111111111112",
  usdc: "UsDCdev1111111111111111111111111111111111111",
  jitoSol: "jtoSdev1111111111111111111111111111111111111",
};

/** The SPEC's SOL/USDC vault just before meeting #14. */
export function demoVault(): VaultState {
  return {
    address: DEMO_VAULT,
    name: "SOL/USDC",
    owner: "7xKpPhantomOwner11111111111111111111119fQ2",
    agent: "AgentFeePayer1111111111111111111111111111111",
    program: "FamiLiarVau1tProgram11111111111111111111111",
    pool: "OrcaWhirlpoolDevnetSoLUsDc111111111111111111",
    mints: { ...DEMO_MINTS },
    // Our devnet pool charges 0.20% (sol/devnet); the live mode takes it from the pool record.
    feeBps: 20,
    price: 142.38,
    valueUsd: 1021.8,
    depositUsd: 1000,
    feesUsd: 18.42,
    range: { lower: 136.2, upper: 149.1 },
    positionOpen: true,
    holdings: { lpSol: 3.52, usdc: 439.38, jitoSol: 0, jitoSolInSol: 0, idleSol: 0.5706 },
    targetSolShare: 0.5,
    goal: { maxBehindHold: -0.03, vsHold: 0.004 },
    tiers: {
      lp: { tier: 2, cap: 2 },
      rebalance: { tier: 1, cap: 2 },
      hedge: { tier: 1, cap: 2 },
      lst: { tier: 2, cap: 2 },
    },
    paused: false,
    lastActionAt: { lp: null, rebalance: null, hedge: null, lst: null },
    readyAt: { lp: null, rebalance: null, hedge: null, lst: null },
    provider: "demo",
    readAt: "",
  };
}

/** The demo program's readyAt: each job's default wait at its tier, from its last action (the program's rule). */
function withReady(vault: VaultState): VaultState {
  for (const job of Object.keys(vault.tiers) as Job[]) {
    vault.readyAt[job] = defaultReadyAt(job, vault.tiers[job].tier, vault.lastActionAt[job]);
  }
  return vault;
}

/** The demo's envelope: honest about being demo numbers, whatever `source` the real tool would carry. */
function demo<T>(data: T, source: Source, tool: string, fetchedAt: string): Sourced<T> {
  return { source, provider: "demo", tool, fetchedAt, cached: false, data };
}

// ------------------------------------------------------------------------------------------------------ program

export interface SentTx {
  signature: string;
  tx: PreparedTx;
}

/** The vault program, in memory: agent instructions are checked against the tier table like the program does. */
export class FakeProgram implements VaultProgram {
  readonly vaults = new Map<string, VaultState>();
  readonly sent: SentTx[] = [];
  /** Owner transactions that landed: signature -> what it did. Tests add to it for the owner's wallet. */
  readonly ownerTxs = new Map<string, { vault: string; owner: string; action: ProgramAction; at?: string }>();
  /** Make the next `send` throw before it lands. */
  failNextSend = false;
  /** Make the next `send` land and then throw (the answer is lost, the transaction is not). */
  loseNextAnswer = false;
  /** The program's allowed gap between the pool price and the reference (DES-961's default, 2%). */
  maxReferenceDeviation = 0.02;
  readonly #references = new WeakMap<PreparedTx, ReferenceQuote | null>();
  #seq = 0;
  readonly #clock: Clock;
  readonly #price: (() => Promise<{ price: number; readAt: string }>) | null;
  /** When each vault's price was last read from the pool. */
  readonly #pricedAt = new Map<string, string>();

  readonly #rescale: ((vault: VaultState, price: number) => VaultState) | null;

  /**
   * `price`, when given, is read on every `read`: the vault takes that pool price and is valued at it (the demo vault
   * on our devnet pool's real price). A failed read fails the vault read: the council never acts on an old price.
   * `rescale`, when given, reshapes a vault the first time its price is read (the demo holdings scaled to that price).
   */
  constructor(
    clock: Clock,
    vaults: VaultState[] = [demoVault()],
    price: (() => Promise<{ price: number; readAt: string }>) | null = null,
    rescale: ((vault: VaultState, price: number) => VaultState) | null = null,
  ) {
    this.#clock = clock;
    this.#price = price;
    this.#rescale = rescale;
    for (const v of vaults) this.vaults.set(v.address, v);
  }

  /**
   * For the state file: the demo vault lives only here, so a restart without it would read back meetings and tiers
   * for a vault that had reset (a false "set by the owner" tier change on the next meeting).
   */
  dump(): { vaults: VaultState[]; pricedAt: [string, string][]; seq: number } {
    return { vaults: [...this.vaults.values()], pricedAt: [...this.#pricedAt], seq: this.#seq };
  }

  restore(saved: { vaults: VaultState[]; pricedAt: [string, string][]; seq: number }): void {
    for (const v of saved.vaults) if (this.vaults.has(v.address)) this.vaults.set(v.address, v);
    for (const [k, v] of saved.pricedAt) if (this.vaults.has(k)) this.#pricedAt.set(k, v);
    this.#seq = Math.max(this.#seq, saved.seq);
  }

  async read(address: string, options: { view?: boolean } = {}): Promise<VaultState> {
    const vault = this.vaults.get(address);
    if (!vault) throw new Error(`no vault ${address}`);
    if (this.#price) {
      try {
        const { price } = await this.#price();
        if (!(price > 0)) throw new Error(`the pool price ${price} is not a price`);
        if (this.#rescale && !this.#pricedAt.has(address)) Object.assign(vault, this.#rescale(vault, price));
        vault.price = price;
        const h = vault.holdings;
        vault.valueUsd = (h.lpSol + h.idleSol + h.jitoSolInSol) * price + h.usdc;
        this.#pricedAt.set(address, this.#clock.now());
      } catch (error) {
        if (!options.view) throw error;
        // The screens get the last state, dated when its price was read (the start price if never).
        return withReady({ ...structuredClone(vault), readAt: this.#pricedAt.get(address) ?? vault.readAt });
      }
    }
    return withReady({ ...structuredClone(vault), readAt: this.#clock.now() });
  }

  async list(): Promise<string[]> {
    return [...this.vaults.keys()].sort();
  }

  async prepare(
    vault: string,
    action: PreparedTx["action"],
    signer: "agent" | "owner",
    reference: ReferenceQuote | null,
  ): Promise<PreparedTx> {
    if (!this.vaults.has(vault)) throw new Error(`no vault ${vault}`);
    const tx = {
      vault,
      action,
      signer,
      base64: Buffer.from(JSON.stringify({ vault, action, signer })).toString("base64"),
    };
    this.#references.set(tx, reference);
    return tx;
  }

  async simulate(tx: PreparedTx): Promise<SimulationResult> {
    const vault = await this.read(tx.vault);
    const a = tx.action;
    if (tx.signer === "owner") return { ok: true, units: 50_000 };
    if (a.kind === "set_tier") {
      // Like the program (DES-961): lowering is always allowed; a raise is one step, up to the owner's cap, and only
      // once the job's wait at its current tier has passed.
      const current = vault.tiers[a.job];
      if (a.tier <= current.tier) return { ok: true, units: 5_000 };
      if (a.tier !== current.tier + 1 || a.tier > current.cap) {
        return {
          ok: false,
          programError: "TierRaiseNotAllowed",
          message: "one step at a time, up to the cap",
          logs: [],
        };
      }
      const ready = vault.readyAt[a.job];
      if (ready !== null && Date.parse(this.#clock.now()) < Date.parse(ready)) {
        return { ok: false, programError: "CooldownActive", message: "the job's wait has not passed", logs: [] };
      }
      return { ok: true, units: 5_000 };
    }
    if (vault.paused) return { ok: false, programError: "AgentPaused", message: "paused", logs: [] };
    // Like the program: every agent instruction but set_tier carries the reference, fresh and near the pool price.
    const reference = this.#references.get(tx) ?? null;
    if (!reference) return { ok: false, programError: "StaleReference", message: "no reference", logs: [] };
    if (Math.abs(vault.price / reference.price - 1) > this.maxReferenceDeviation) {
      return { ok: false, programError: "ReferenceMismatch", message: "pool price off the reference", logs: [] };
    }
    // Like the program: closing needs an open position; reopening from idle keeps the last range's width.
    const closed = positionClosed(vault);
    if (a.kind === "close_range" && (closed || !hasRange(vault.range))) {
      return { ok: false, programError: "NoOpenPosition", message: "no position to close", logs: [] };
    }
    const job: Job =
      a.kind === "move_range" || a.kind === "close_range" ? "lp" : a.kind === "swap" ? "rebalance" : "lst";
    const size =
      a.kind === "swap" ? a.amountUsd : a.kind === "move_range" || a.kind === "close_range" ? 0 : a.sol * vault.price;
    const check = checkLimits({
      job,
      tier: vault.tiers[job].tier,
      paused: vault.paused,
      base: vault.valueUsd,
      size,
      reducesOnly: a.kind === "unstake",
      closing: a.kind === "close_range",
      // Like the program's check_range: an agent move shifts the range at most 1/2/4 widths by LP tier.
      ...(a.kind === "move_range" ? { shiftWidths: shiftWidths(vault.range, a) } : {}),
      readyAt: vault.readyAt[job],
      now: this.#clock.now(),
    });
    if (!check.ok) return { ok: false, programError: check.error, message: check.detail, logs: [] };
    return { ok: true, units: 120_000 };
  }

  async send(tx: PreparedTx): Promise<{ signature: string }> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error("connection reset");
    }
    if (tx.signer !== "agent") throw new Error("the agent only sends its own transactions");
    const signature = `${"5".repeat(8)}FakeSig${String(++this.#seq).padStart(4, "0")}`;
    this.sent.push({ signature, tx });
    const vault = this.vaults.get(tx.vault);
    if (!vault) throw new Error(`no vault ${tx.vault}`);
    const a = tx.action;
    const now = this.#clock.now();
    switch (a.kind) {
      case "move_range":
        if (positionClosed(vault)) {
          // Reopening from idle as DES-961's adapter does: the move budget plus the LP tier's share of idle, no swap,
          // at the liquidity the scarcer token allows (`reopenFromIdle`); the rest stays idle.
          const h = vault.holdings;
          const idle = { amountA: h.idleSol, amountB: h.usdc };
          const lp = reopenFromIdle(vault, idle, vault.price, { lower: a.lower, upper: a.upper }, "agent");
          h.lpSol = lp.amountA;
          h.idleSol = Math.max(0, h.idleSol - lp.amountA);
          h.lpUsdc = lp.amountB;
          vault.positionOpen = true;
          vault.moveBudgetUsd = 0;
        }
        vault.range = { lower: a.lower, upper: a.upper };
        vault.lastActionAt.lp = now;
        break;
      case "close_range": {
        // Every token of the position to idle; the range stays as the last one, and the wait is not restarted.
        const lp = positionOf(vault).lp;
        const h = vault.holdings;
        vault.moveBudgetUsd = lp.amountA * vault.price + lp.amountB;
        h.idleSol += h.lpSol;
        h.lpSol = 0;
        h.lpUsdc = 0;
        vault.positionOpen = false;
        break;
      }
      case "swap":
        vault.lastActionAt.rebalance = now;
        break;
      case "stake":
        vault.holdings.idleSol = Math.max(0, vault.holdings.idleSol - a.sol);
        vault.holdings.jitoSolInSol += a.sol;
        vault.holdings.jitoSol += a.sol / 1.07;
        vault.lastActionAt.lst = now;
        break;
      case "unstake":
        vault.holdings.jitoSolInSol = Math.max(0, vault.holdings.jitoSolInSol - a.sol);
        vault.holdings.jitoSol = vault.holdings.jitoSolInSol / 1.07;
        vault.holdings.idleSol += a.sol;
        vault.lastActionAt.lst = now;
        break;
      case "set_tier":
        // A raise starts the new tier's wait; a lowering leaves the clock alone.
        if (a.tier > vault.tiers[a.job].tier) vault.lastActionAt[a.job] = now;
        vault.tiers[a.job].tier = a.tier;
        break;
    }
    if (this.loseNextAnswer) {
      this.loseNextAnswer = false;
      throw new Error("timed out waiting for the answer");
    }
    return { signature };
  }

  async confirmOwnerTx(
    signature: string,
    expected: { vault: string; owner: string; action: ProgramAction; after?: string },
  ): Promise<"confirmed" | "mismatch" | "failed" | "not-found"> {
    const landed = this.ownerTxs.get(signature);
    if (!landed) return this.sent.some((s) => s.signature === signature) ? "mismatch" : "not-found";
    const { at, ...did } = landed;
    const { after, ...want } = expected;
    // Like the adapter: a transaction from more than a minute before the request does not answer it.
    if (after !== undefined && at !== undefined && Date.parse(at) < Date.parse(after) - 60_000) return "mismatch";
    return JSON.stringify(did) === JSON.stringify(want) ? "confirmed" : "mismatch";
  }

  /** An owner transaction's time as it landed (`ownerTxs` `at`), or null. */
  async blockTime(signature: string): Promise<string | null> {
    return this.ownerTxs.get(signature)?.at ?? null;
  }
}

// ------------------------------------------------------------------------------------------------------ data

function passing(mint: string, symbol: string): TokenCheck {
  return { mint, symbol, tag: null, cluster: "devnet", ok: true, blocks: [], notes: [] };
}

/**
 * Outside signals as sol/data reports them. Default: the SPEC's meeting, open interest +24% in an hour (on, waking),
 * funding 3.1× its 7-day average under the 3× floor rules (on too), volatility not readable.
 */
export function demoSignals(
  over: { oi?: number | null; fundingVs?: number | null; wake?: boolean } = {},
): OutsideSignals {
  const oi = over.oi === undefined ? 0.24 : over.oi;
  const fundingVs = over.fundingVs === undefined ? 3.1 : over.fundingVs;
  const signals: OutsideSignals["signals"] = [
    {
      kind: "open-interest",
      on: oi !== null && Math.abs(oi) >= 0.2,
      value: oi,
      threshold: 0.2,
      text: oi === null ? null : `open interest ${oi >= 0 ? "+" : "−"}${Math.trunc(Math.abs(oi) * 100)}% in 1h`,
      waiting: oi === null ? "Open interest change needs an hour of samples: 35 min so far." : null,
    },
    {
      kind: "funding",
      on: fundingVs !== null && fundingVs >= 3,
      value: fundingVs,
      threshold: 3,
      text: fundingVs === null ? null : `funding ${fundingVs.toFixed(1)}× its 7-day average`,
      waiting: fundingVs === null ? "Funding average needs 24 h of unbroken samples: 0.6 h so far." : null,
    },
    {
      kind: "volatility",
      on: false,
      value: null,
      threshold: 2,
      text: null,
      waiting: "The pool's candles could not be read.",
    },
  ];
  const on = signals.filter((x) => x.on && x.text !== null).map((x) => x.text as string);
  const wake = over.wake ?? on.length > 0;
  return {
    openInterestChange1h: oi,
    fundingHourly: -0.00004,
    fundingAverage: fundingVs === null ? null : { hourly: -0.0000129, windowHours: 168 },
    fundingVsAverage: fundingVs,
    volatilityVsDay: null,
    signals,
    risk: on.length > 0,
    wake: { on: wake && on.length > 0, detail: wake ? (on[0] ?? null) : null, details: wake ? on : [] },
  };
}

/** CoinGecko data and scoring tools with the SPEC's meeting #14 numbers. Tests change fields directly. */
/** A day of hourly JitoSOL/SOL points at one ratio, the last at `end` (unix seconds): the LST numbers' market ratios. */
export function flatRatios(ratio: number, end = 1_796_000_000): RatioPoint[] {
  return Array.from({ length: 24 }, (_, i) => ({ t: end - (23 - i) * 3600, ratio }));
}

export class FakeData implements MarketData, StakePool, SignalFeed {
  /** sol/data's verdict per mint; a test blocks a token by setting `ok: false` and a sentence in `blocks`. */
  tokens: Record<string, TokenCheck> = {
    [DEMO_MINTS.sol]: passing(DEMO_MINTS.sol, "SOL"),
    [DEMO_MINTS.usdc]: passing(DEMO_MINTS.usdc, "USDC"),
    [DEMO_MINTS.jitoSol]: passing(DEMO_MINTS.jitoSol, "JitoSOL"),
  };
  referenceAgeSec = 12;
  referencePrice = 142.95;
  /** sol/data's judged reading (the SPEC's meeting: open interest +24% in an hour). `check()` returns it as is. */
  outsideNow: OutsideSignals = demoSignals();
  /** How many times the watch loop checked. */
  checks = 0;
  candidates: RangeCandidate[] = [
    {
      id: "hold",
      label: "Hold",
      lower: 136.2,
      upper: 149.1,
      feeUsd: 1.1,
      lvrUsd: 0.62,
      costUsd: 0,
      swapUsd: 0,
      narrower: false,
    },
    {
      id: "twap",
      label: "Center on 1h TWAP",
      lower: 137.4,
      upper: 150.5,
      feeUsd: 2.41,
      lvrUsd: 0.71,
      costUsd: 0.18,
      swapUsd: 88.1,
      narrower: false,
    },
    {
      id: "price",
      label: "Center on price",
      lower: 138.1,
      upper: 151.2,
      feeUsd: 2.64,
      lvrUsd: 0.74,
      costUsd: 0.18,
      swapUsd: 96.4,
      narrower: false,
    },
    {
      id: "reference",
      label: "Center on reference",
      lower: 138.4,
      upper: 151.5,
      feeUsd: 2.6,
      lvrUsd: 0.74,
      costUsd: 0.18,
      swapUsd: 99.2,
      narrower: false,
    },
  ];
  rebalance: RebalanceEconomics = {
    side: "sell_sol",
    swapUsd: 71.5,
    gainUsd: 0.12,
    costUsd: 0.09,
    solShare: 0.57,
    targetSolShare: 0.5,
    limitedByIdle: false,
  };
  hedge: HedgePaper = {
    deltaSol: 3.52,
    shortSol: 0.78,
    targetRatio: 0.25,
    fundingAgainstDaily: -0.00096,
    swingChange24h: -0.23,
    justMoved: true,
    outOfRange: null,
  };
  lst: LstEconomics = {
    idleSol: 0.5706,
    needSol: 0,
    jitoSolHeld: 0,
    apy: 0.072,
    unstakeCost: 0.001,
    expectedIdleDays: 7,
    marketRatios: flatRatios(1.0698),
  };
  /** The stake pool account's ratio (the `StakePool` port, here for convenience). */
  poolRatioNow: number | null = 1.07;
  /** Results the data layer has scored, oldest first. */
  scoredQueue: ScoredResult[] = [];
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async tokenSafety(vault: VaultState): Promise<Sourced<VaultTokenSafety>> {
    const mints = [vault.mints.sol, vault.mints.usdc, vault.mints.jitoSol].filter((m): m is string => m !== null);
    const tokens = mints.map((mint) => {
      const t = this.tokens[mint];
      if (!t) throw new Error(`unknown mint ${mint}`);
      return t;
    });
    const blocks = tokens.flatMap((t) => t.blocks.map((b) => `${t.symbol ?? t.mint}: ${b}`));
    return demo({ ok: blocks.length === 0, blocks, tokens }, "mainnet-data", "token_safety", this.#clock.now());
  }
  async reference(): Promise<Sourced<ReferenceQuote>> {
    const at = new Date(Date.parse(this.#clock.now()) - this.referenceAgeSec * 1000).toISOString();
    return demo({ price: this.referencePrice, at }, "mainnet-data", "coingecko.simple_price", at);
  }
  async outsideSignals(): Promise<Sourced<OutsideSignals>> {
    return demo(this.outsideNow, "mainnet-data", "outside_signals", this.#clock.now());
  }
  async check(): Promise<Sourced<OutsideSignals>> {
    this.checks += 1;
    return this.outsideSignals();
  }
  async moveEconomics(): Promise<Sourced<RangeCandidate[]>> {
    return demo(this.candidates, "mainnet-data", "move_economics", this.#clock.now());
  }
  async rebalanceEconomics(): Promise<Sourced<RebalanceEconomics>> {
    return demo(this.rebalance, "mainnet-data", "rebalance_economics", this.#clock.now());
  }
  async hedgePaper(_vault: VaultState, _hedge: HedgeInput): Promise<Sourced<HedgePaper>> {
    return demo(this.hedge, "paper", "hedge_paper", this.#clock.now());
  }
  async lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>> {
    // Follows the vault: SOL staked in an earlier meeting is not idle any more.
    const lst = {
      ...this.lst,
      idleSol: Math.min(this.lst.idleSol, vault.holdings.idleSol),
      jitoSolHeld: Math.max(this.lst.jitoSolHeld, vault.holdings.jitoSol),
    };
    return demo(lst, "mainnet-data", "lst_economics", this.#clock.now());
  }
  async poolRatio(): Promise<Sourced<number | null>> {
    return demo(this.poolRatioNow, "devnet", "stake_pool", this.#clock.now());
  }
  async scored(vault: string, since: string | null): Promise<ScoredResult[]> {
    return this.scoredQueue.filter((r) => r.vault === vault && (since === null || r.at >= since));
  }
}

// ------------------------------------------------------------------------------------------------------ model

/** `{Fn}` for the fact whose label is `label` in the prompt's facts table. */
export function cite(prompt: string, label: string): string {
  for (const line of prompt.split("\n")) {
    const [id, rest] = line.split("\t");
    if (id && rest?.startsWith(`${label} = `)) return `{${id}}`;
  }
  throw new Error(`no fact "${label}" in the prompt`);
}

/**
 * The fixed answers the tests and the keyless demo use. Lumen proposes all three centers, Nyx passes (or opposes
 * with `nyx: "oppose"`), Kit takes the first option of each job.
 */
export function demoModel(options: { nyx?: "pass" | "oppose"; kit?: Partial<Record<Job, string>> } = {}) {
  return new ScriptedModel((request: ModelRequest) => {
    const p = request.prompt;
    if (request.agent === "lumen") {
      return {
        read: "trend-up",
        proposed: ["price", "twap", "reference"],
        statement: `Open interest rose ${cite(p, "Open interest change, 1 h")} in an hour and the price is near the top of the range. Centering on the pool price gains ${cite(p, "Center on price: gain over holding")} over keeping it.`,
      };
    }
    const properties = (request.schema as { properties: Record<string, unknown> }).properties;
    if (request.agent === "kit" && !("choices" in properties)) {
      // The vault page's chat (DES-1010): one fixed answer citing the vault now.
      return { statement: `From the chat I can only read: the vault is worth ${cite(p, "Now: vault value")} now.` };
    }
    if (request.agent === "nyx") {
      const out: Record<string, { verdict: string; statement: string }> = {};
      for (const job of Object.keys(properties)) {
        out[job] = {
          verdict: options.nyx ?? "pass",
          statement:
            job === "lp"
              ? `The move clears its bar of ${cite(p, "Center on price: bar to clear")}. Longs are crowded, so I would not go further than that.`
              : `Inside its tier. Nothing here worries me.`,
        };
      }
      return out;
    }
    const choiceProps = (properties.choices as { properties: Record<string, { enum: string[] }> }).properties;
    const choices: Record<string, string> = {};
    for (const [job, schema] of Object.entries(choiceProps)) {
      choices[job] = options.kit?.[job as Job] ?? (schema.enum[0] as string);
    }
    return {
      choices,
      statement: `Moving the range: it gains ${cite(p, "Center on price: gain over holding")} over holding, and the idle SOL goes to JitoSOL.`,
    };
  });
}

export function fixedClock(start: string): Clock & { advance(minutes: number): void; set(iso: string): void } {
  let t = Date.parse(start);
  return {
    now: () => new Date(t).toISOString(),
    advance(minutes: number) {
      t += minutes * 60_000;
    },
    set(iso: string) {
      t = Date.parse(iso);
    },
  };
}

/** The SPEC's last five scored results (13:00 back to 09:00), for a demo track record. */
export function demoResults(vault: string, day = "2026-12-08"): ScoredResult[] {
  const at = (h: string) => `${day}T${h}:30:00.000Z`;
  return [
    { vault, meeting: `${vault}-m9`, job: "lp", vsBaseline: 0.0009, source: "devnet", at: at("09") },
    {
      vault,
      meeting: `${vault}-m10`,
      job: "rebalance",
      vsBaseline: 0.0007,
      source: "devnet",
      at: at("10"),
    },
    { vault, meeting: `${vault}-m11`, job: "lp", vsBaseline: -0.0021, source: "devnet", at: at("11") },
    { vault, meeting: `${vault}-m12`, job: "hedge", vsBaseline: 0.0023, source: "paper", at: at("12") },
  ] satisfies ScoredResult[];
}
