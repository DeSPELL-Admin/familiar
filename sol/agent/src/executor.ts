/**
 * The executor: turns a council choice into a transaction or a signature request.
 *
 *   inside the job's tier  -> the agent key sends the program instruction (simulated first)
 *   over it, a narrower width, a stale reference, paused, a depeg -> a signature request for the owner's wallet
 *   the job's wait not over -> nothing is sent; the outcome says until when
 *   hedge (paper)          -> nothing is ever sent; the paper short is recorded inside the tier, or asked for over it
 *
 * The vault is read again right before sending: the owner can lower a tier or pause at any time. The program enforces
 * the same limits on-chain; this check only decides who should sign. Each `<vault>:<meeting>:<job>` is handled once,
 * so a retried meeting never sends twice. A newer request or an executed action for a job expires that job's older
 * pending requests: the owner only ever signs the latest need.
 */
import { checkLimits, LP_SHIFT_WIDTHS } from "./jobs.ts";
import type { Clock, PreparedTx, ProgramAction, ReferenceQuote, VaultProgram, VaultState } from "./ports.ts";
import { shiftWidths } from "./scoring.ts";
import type { AgentStore } from "./store.ts";
import type {
  Job,
  JobChoice,
  Outcome,
  OwnerOnlyReason,
  OwnerTierChoice,
  ProgramErrorName,
  SignatureRequest,
  Source,
  Tier,
} from "./types.ts";

export interface ActInput {
  vault: string;
  meeting: string;
  job: Job;
  choice: Exclude<JobChoice, { kind: "hold" }>;
  /** Size in the job's limit unit: USD of the vault, or SOL of LP delta for the hedge. */
  size: number;
  /** The base the tier share applies to, in the same unit. */
  base: number;
  narrowsWidth?: boolean;
  referenceStale?: boolean;
  /** Smaller hedge, unstake back to SOL: allowed at any tier. */
  reducesOnly?: boolean;
  /** The CoinGecko quote the meeting checked; the program needs it on every agent instruction. */
  reference?: ReferenceQuote | null;
  /** Always ask the owner (a depeg), whatever the tier says. */
  ownerOnly?: { reason: OwnerOnlyReason; detail: string };
  /** A rehearsal's forced choice (`SOL_AGENT_FORCE_ACTION`): an owner's request says so. */
  forced?: true;
}

export interface ActResult {
  outcome: Outcome;
  limit: number;
}

/** Errors a simulation can return that mean "the owner can still sign this". */
const OWNER_CAN_SIGN: readonly ProgramErrorName[] = [
  "OverTierLimit",
  "WidthNeedsOwner",
  "StaleReference",
  "AgentPaused",
];

export class Executor {
  readonly #program: VaultProgram;
  readonly #store: AgentStore;
  readonly #clock: Clock;
  readonly #explorer: (signature: string) => string;
  #requestSeq = 0;
  /**
   * Per vault and job: how many raises the owner asked, and which ask last became a request (DES-1014). An ask that
   * finishes after a newer one was filed is dropped; a newer ask that fails does not drop an older one.
   */
  readonly #raiseAsks = new Map<string, number>();
  readonly #raiseFiled = new Map<string, number>();

  constructor(options: {
    program: VaultProgram;
    store: AgentStore;
    clock: Clock;
    explorer: (signature: string) => string;
  }) {
    this.#program = options.program;
    this.#store = options.store;
    this.#clock = options.clock;
    this.#explorer = options.explorer;
  }

  /** The request counter, for the state file: request ids must not repeat after a restart. */
  dump(): { requestSeq: number } {
    return { requestSeq: this.#requestSeq };
  }

  restore(saved: { requestSeq: number }): void {
    this.#requestSeq = Math.max(this.#requestSeq, saved.requestSeq);
  }

  async act(input: ActInput): Promise<ActResult> {
    const key = `${input.vault}:${input.meeting}:${input.job}`;
    const done = this.#store.handled.get(key);
    if (done) return done;
    // Claim the key before any await: a second call for the same meeting and job sees it and sends nothing.
    this.#store.handled.set(key, { outcome: { status: "failed", reason: "in progress" }, limit: Number.NaN });
    let result: ActResult;
    try {
      result = input.job === "hedge" ? await this.#paper(input) : await this.#onChain(input);
    } catch (error) {
      result = { outcome: { status: "failed", reason: `executor error: ${message(error)}` }, limit: NaN };
    }
    this.#store.handled.set(key, result);
    const outcome = result.outcome;
    if (outcome.status === "executed" || outcome.status === "needs-signature") {
      const keep = outcome.status === "needs-signature" ? outcome.request : null;
      for (const s of this.#store.signatures) {
        // The owner's own tier raise (DES-1014) is no council request: a move of the same job leaves it pending.
        if (
          s.vault === input.vault &&
          s.job === input.job &&
          s.status === "pending" &&
          s.id !== keep &&
          !isOwnerTier(s)
        ) {
          s.status = "expired";
        }
      }
    }
    return result;
  }

  async #paper(input: ActInput): Promise<ActResult> {
    if (input.choice.kind !== "hedge_resize") throw new Error(`hedge cannot ${input.choice.kind}`);
    const vault = await this.#program.read(input.vault);
    const tier = vault.tiers.hedge.tier;
    const check = checkLimits({
      job: "hedge",
      tier,
      paused: vault.paused,
      base: input.base,
      size: input.size,
      readyAt: vault.readyAt.hedge,
      now: this.#clock.now(),
      reducesOnly: input.reducesOnly ?? false,
    });
    if (!check.ok) {
      if (check.error === "CooldownActive") return { outcome: waiting(check.waitUntil), limit: check.limit };
      return { outcome: this.#request(input, vault, check.error, check.detail, check.limit, null), limit: check.limit };
    }
    const hedge = this.#store.hedge(input.vault);
    hedge.shortSol = input.choice.toSol;
    hedge.updatedAt = this.#clock.now();
    return { outcome: { status: "executed", source: "paper", signature: null, explorer: null }, limit: check.limit };
  }

  async #onChain(input: ActInput): Promise<ActResult> {
    const action = toAction(input.choice);
    const vault = await this.#program.read(input.vault);
    const tier = vault.tiers[input.job].tier;
    // The share applies to the vault's value now, like the program's check, not the value the meeting started with.
    const base = vault.valueUsd;
    // A move without a swap is held by how far it shifts the range the vault has now, as the program checks it.
    const shift =
      action.kind === "move_range" && action.swap === false && input.job === "lp"
        ? { widths: shiftWidths(vault.range, action), allowed: LP_SHIFT_WIDTHS[tier] }
        : undefined;
    const check = checkLimits({
      job: input.job,
      tier,
      paused: vault.paused,
      base,
      size: input.size,
      narrowsWidth: input.narrowsWidth ?? false,
      ...(shift ? { shiftWidths: shift.widths } : {}),
      referenceStale: input.referenceStale ?? false,
      reducesOnly: input.reducesOnly ?? false,
      closing: action.kind === "close_range",
      readyAt: vault.readyAt[input.job],
      now: this.#clock.now(),
    });
    // To the owner: a signature request with their transaction, or held when it cannot be built.
    const askOwner = async (reason: SignatureRequest["reason"], detail: string): Promise<ActResult> => {
      const owner = await this.#ownerTx(input.vault, action);
      if ("error" in owner) {
        return {
          outcome: { status: "blocked", reason: `The owner's transaction could not be built: ${owner.error}` },
          limit: check.limit,
        };
      }
      return { outcome: this.#request(input, vault, reason, detail, check.limit, owner, shift), limit: check.limit };
    };
    if (input.ownerOnly) {
      // At the goal limit a running wait is still a waiting card: the owner is asked only for what could go now.
      if (input.ownerOnly.reason === "GoalLimit" && !check.ok && check.error === "CooldownActive") {
        return { outcome: waiting(check.waitUntil), limit: check.limit };
      }
      return askOwner(input.ownerOnly.reason, input.ownerOnly.detail);
    }
    if (!check.ok) {
      if (check.error === "CooldownActive") return { outcome: waiting(check.waitUntil), limit: check.limit };
      return askOwner(check.error, check.detail);
    }

    let tx: PreparedTx;
    try {
      tx = await this.#program.prepare(input.vault, action, "agent", input.reference ?? null);
    } catch (error) {
      // Nothing was built, so nothing was sent: held, and the next meeting looks again. The adapter refuses, for one,
      // a move without a swap whose tokens put nothing into the new range (DES-961), rather than close into nothing.
      const reason = `The transaction could not be built: ${message(error)}`;
      return { outcome: { status: "blocked", reason }, limit: check.limit };
    }
    const simulation = await this.#program.simulate(tx);
    if (!simulation.ok) {
      const error = simulation.programError;
      if (error === "CooldownActive") return { outcome: waiting(null), limit: check.limit };
      if (error === "ReferenceMismatch") {
        // Never sent to the owner: signing would trade at the pool's off price. The next meeting tries again.
        const reason = `The pool is off the CoinGecko reference (ReferenceMismatch): held until the next meeting`;
        return { outcome: { status: "blocked", reason }, limit: check.limit };
      }
      if (error && OWNER_CAN_SIGN.includes(error)) {
        return askOwner(error, `The program refused the agent: ${simulation.message}`);
      }
      return {
        outcome: { status: "failed", reason: `simulation failed: ${error ?? simulation.message}` },
        limit: check.limit,
      };
    }
    try {
      const { signature } = await this.#program.send(tx);
      // Leaving the pool moves the LP's delta too (to none): the hedge follows it like a move.
      if (action.kind === "move_range" || action.kind === "close_range") {
        this.#store.lastMoveAt.set(input.vault, this.#clock.now());
      }
      return { outcome: executed("devnet", signature, this.#explorer(signature)), limit: check.limit };
    } catch (error) {
      // The answer was lost, not necessarily the transaction. The key stays claimed, so it is never sent again.
      return {
        outcome: { status: "failed", reason: `send failed, not retried: ${message(error)}` },
        limit: check.limit,
      };
    }
  }

  /**
   * The owner's transaction. The adapter refuses a vault this agent key does not run, and a read can fail: either way
   * no request goes out without a transaction the owner could sign (the job holds and the next meeting tries again).
   */
  async #ownerTx(vault: string, action: ProgramAction): Promise<PreparedTx | { error: string }> {
    try {
      return await this.#program.prepare(vault, action, "owner", null);
    } catch (error) {
      return { error: message(error) };
    }
  }

  /**
   * A fresh owner transaction for a pending request: its blockhash runs out about a minute after it was built, so the
   * sign screen asks for one when it opens (POST /signatures/:id/tx).
   */
  async refreshTransaction(id: string): Promise<SignatureRequest> {
    const request = this.#store.signature(id);
    if (!request) throw new ResolveError(404, `no signature request ${id}`);
    if (request.status !== "pending") throw new ResolveError(409, `request ${id} is already ${request.status}`);
    if (isPaper(request)) throw new ResolveError(409, `request ${id} is a paper hedge: it has no transaction`);
    if (request.choice.kind === "set_tier") await this.#expireStaleRaise(request, request.choice);
    const owner = await this.#ownerTx(
      request.vault,
      toAction(request.choice as Exclude<SignatureRequest["choice"], { kind: "hold" }>),
    );
    if ("error" in owner) throw new ResolveError(502, `the owner's transaction could not be built: ${owner.error}`);
    // Re-checked after the await: an answer may have landed meanwhile.
    if (request.status !== "pending") throw new ResolveError(409, `request ${id} is already ${request.status}`);
    request.transaction = owner.base64;
    request.transactionExpiresAt = owner.expiresAt ?? null;
    return request;
  }

  /**
   * A tier raise the owner asked for in the chat (DES-1014): a signature request carrying the owner's set_tier, shown
   * and answered like any other (POST /signatures/:id/tx for a fresh transaction, then the signed answer, confirmed on
   * chain). The program lets the owner set any tier up to 3, above the cap too. A newer raise for the same job replaces
   * a pending one. ResolveError 409 when the job is already at that tier or above, 502 when the transaction cannot
   * be built (nothing is kept then).
   */
  async requestOwnerTier(input: {
    vault: string;
    job: Job;
    tier: Tier;
    meeting?: string | null;
  }): Promise<SignatureRequest> {
    // The latest ask wins even when an earlier one's reads finish after it.
    const key = `${input.vault}:${input.job}`;
    const ask = (this.#raiseAsks.get(key) ?? 0) + 1;
    this.#raiseAsks.set(key, ask);
    const vault = await this.#readVault(input.vault);
    const from = vault.tiers[input.job].tier;
    if (input.tier <= from) {
      throw new ResolveError(
        409,
        `${input.job} is already at Tier ${from}; a raise must go above it (asked Tier ${input.tier})`,
      );
    }
    const choice: OwnerTierChoice = { kind: "set_tier", job: input.job, from, tier: input.tier };
    const owner = await this.#ownerTx(input.vault, toAction(choice));
    if ("error" in owner) throw new ResolveError(502, `the owner's transaction could not be built: ${owner.error}`);
    if ((this.#raiseFiled.get(key) ?? 0) > ask) {
      throw new ResolveError(409, `a newer raise for ${input.job} replaced this one`);
    }
    this.#raiseFiled.set(key, ask);
    for (const s of this.#store.signatures) {
      if (s.vault === input.vault && s.job === input.job && s.status === "pending" && isOwnerTier(s))
        s.status = "expired";
    }
    const request: SignatureRequest = {
      id: `sig-${vault.address.slice(0, 6)}-${++this.#requestSeq}-${input.job}`,
      vault: vault.address,
      meeting: input.meeting ?? "",
      job: input.job,
      choice,
      reason: "OwnerRaise",
      detail: `The owner asked to raise ${input.job} from Tier ${from} to Tier ${input.tier}: only the owner's signature does that`,
      sizeUsd: 0,
      limitUsd: 0,
      transaction: owner.base64,
      transactionExpiresAt: owner.expiresAt ?? null,
      status: "pending",
      createdAt: this.#clock.now(),
      signature: null,
    };
    this.#store.signatures.push(request);
    return request;
  }

  /**
   * The sign screen gets a raise's transaction only while the job is at the tier it was asked at. Since then the agent
   * may have stepped the job up or down, or the owner set it from the wallet: signing then could lower the tier, or jump
   * it further than the owner asked (Tier 1 → 2 asked, the job dropped to 0, signing jumps 0 → 2). Such a request
   * expires (409); the owner asks again. set_tier is absolute and the program does not check the tier it starts from,
   * so a change in the minute between this check and the owner's signature is not caught.
   */
  async #expireStaleRaise(request: SignatureRequest, choice: OwnerTierChoice): Promise<void> {
    const now = (await this.#readVault(request.vault)).tiers[choice.job].tier;
    if (now === choice.from) return;
    if (request.status === "pending") request.status = "expired";
    throw new ResolveError(
      409,
      `${choice.job} is at Tier ${now} now, not Tier ${choice.from} as when the raise to Tier ${choice.tier} was asked: ask again`,
    );
  }

  /** The vault for an owner request: a read that fails is a 502, like a transaction that cannot be built. */
  async #readVault(address: string): Promise<VaultState> {
    try {
      return await this.#program.read(address);
    } catch (error) {
      throw new ResolveError(502, `the vault could not be read: ${message(error)}`);
    }
  }

  #request(
    input: ActInput,
    vault: VaultState,
    reason: SignatureRequest["reason"],
    detail: string,
    limit: number,
    tx: PreparedTx | null,
    shift?: { widths: number; allowed: number },
  ): Outcome {
    const request: SignatureRequest = {
      id: `sig-${vault.address.slice(0, 6)}-${++this.#requestSeq}-${input.job}`,
      vault: vault.address,
      meeting: input.meeting,
      job: input.job,
      choice: input.choice,
      reason,
      detail,
      sizeUsd: input.job === "hedge" ? input.size * vault.price : input.size,
      limitUsd: input.job === "hedge" ? limit * vault.price : limit,
      ...(shift ? { shift } : {}),
      transaction: tx?.base64 ?? null,
      transactionExpiresAt: tx?.expiresAt ?? null,
      status: "pending",
      createdAt: this.#clock.now(),
      signature: null,
      ...(input.forced ? { forced: true as const } : {}),
    };
    this.#store.signatures.push(request);
    return { status: "needs-signature", request: request.id, reason };
  }

  /**
   * The owner's answer from the sign screen. A signed request is only marked signed once its transaction is confirmed
   * on-chain; a paper hedge request has no transaction and is applied as signed.
   */
  async resolve(
    id: string,
    answer: { status: "signed"; signature: string | null } | { status: "rejected" },
  ): Promise<SignatureRequest> {
    const request = this.#store.signature(id);
    if (!request) throw new ResolveError(404, `no signature request ${id}`);
    // An expired request still takes the owner's transaction once it is confirmed on chain: the move happened (the
    // request may have expired while the owner signed), so the record says so. Any other answer needs it pending.
    const late = request.status === "expired" && answer.status === "signed" && !isPaper(request);
    if (request.status !== "pending" && !late) {
      throw new ResolveError(409, `request ${id} is already ${request.status}`);
    }
    if (answer.status === "rejected") {
      request.status = "rejected";
      return request;
    }
    if (isPaper(request)) {
      if (request.choice.kind === "hedge_resize") {
        const hedge = this.#store.hedge(request.vault);
        hedge.shortSol = request.choice.toSol;
        hedge.updatedAt = this.#clock.now();
      }
      request.status = "signed";
      request.signedAt = this.#clock.now();
      return request;
    }
    const signature = answer.signature?.trim() || null;
    if (!signature) throw new ResolveError(400, "a signed request needs the transaction signature");
    if (this.#store.signatures.some((s) => s.signature === signature)) {
      throw new ResolveError(409, `transaction ${signature} already answers another request`);
    }
    // The transaction must be the one asked for: this vault, this instruction, signed by the vault's owner.
    const vault = await this.#program.read(request.vault);
    const status = await this.#program.confirmOwnerTx(signature, {
      vault: request.vault,
      owner: vault.owner,
      action: toAction(request.choice as Exclude<SignatureRequest["choice"], { kind: "hold" }>),
      // An owner's older transaction with the same instruction cannot answer a newer request.
      after: request.createdAt,
    });
    // A tier raise is recorded at the time it landed on chain, not when a meeting next reads it (DES-1038).
    const landedAt =
      status === "confirmed" && request.choice.kind === "set_tier"
        ? await this.#program.blockTime(signature).catch(() => null)
        : null;
    // Re-checked after the awaits: another answer may have landed meanwhile (expiring meanwhile is no answer).
    if (request.status !== "pending" && request.status !== "expired") {
      throw new ResolveError(409, `request ${id} is already ${request.status}`);
    }
    if (this.#store.signatures.some((s) => s.signature === signature)) {
      throw new ResolveError(409, `transaction ${signature} already answers another request`);
    }
    if (status !== "confirmed") throw new ResolveError(409, `transaction ${signature} is ${status}`);
    request.status = "signed";
    request.signature = signature;
    request.signedAt = this.#clock.now();
    if (landedAt) request.landedAt = landedAt;
    if (request.choice.kind === "move_range" || request.choice.kind === "close_range") {
      this.#store.lastMoveAt.set(request.vault, this.#clock.now());
    }
    return request;
  }
}

/** The owner's own tier raise from the chat (DES-1014), not a council request. */
function isOwnerTier(request: Pick<SignatureRequest, "choice">): boolean {
  return request.choice.kind === "set_tier";
}

/** A paper hedge request: applied as signed, no transaction. A hedge tier raise is a real set_tier. */
function isPaper(request: Pick<SignatureRequest, "job" | "choice">): boolean {
  if (isOwnerTier(request)) return false;
  return request.job === "hedge" || request.choice.kind === "hold" || request.choice.kind === "hedge_resize";
}

export class ResolveError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function toAction(choice: Exclude<JobChoice, { kind: "hold" }> | OwnerTierChoice): ProgramAction {
  switch (choice.kind) {
    case "set_tier":
      return { kind: "set_tier", job: choice.job, tier: choice.tier };
    case "move_range":
      return {
        kind: "move_range",
        lower: choice.lower,
        upper: choice.upper,
        ...(choice.swap === false ? { swap: false as const } : {}),
      };
    case "close_range":
      return { kind: "close_range" };
    case "swap":
      return { kind: "swap", side: choice.side, amountUsd: choice.amountUsd };
    case "stake":
      return { kind: "stake", sol: choice.sol };
    case "unstake":
      return { kind: "unstake", sol: choice.sol };
    case "hedge_resize":
      throw new Error("the hedge is paper: it has no program instruction");
  }
}

function executed(source: Source, signature: string | null, explorer: string | null): Outcome {
  return { status: "executed", source, signature, explorer };
}

function waiting(until: string | null | undefined): Outcome {
  return { status: "waiting", until: until ?? "unknown" };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
