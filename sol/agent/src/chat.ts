/**
 * The vault page's chat (DES-1010): the vault's owner asks the council a question and Kit answers from the last
 * meeting's facts and decisions and the vault as it is now. A question is read-only: its answer never trades, moves a
 * range, changes a tier or wakes a meeting; asked to act, Kit says the council acts in its meetings.
 *
 * "Move it now" (DES-1011, `move: true`) calls a meeting for the vault, the same meeting a wake runs (`reason:
 * "owner"`), so it acts only within the vault's tiers and checks. It takes minutes with Claude: the turn comes back
 * `running` at once and ends `answered` with Kit's statement from that meeting, or `failed`. While it runs, every other
 * line for the vault waits (409 names the running turn); a move while a woken meeting runs is refused the same way.
 *
 * Numbers work as in a meeting: Kit cites them from a facts table as {ID} and never writes a digit, so an answer cannot
 * state a figure the agent did not read (`fillStatement`). An answer that does not check out is asked again once, then
 * the turn is `failed` with a fixed sentence. The owner check is the web's (a wallet-signed message, as for the goal).
 * Bounded: a question of at most 500 characters, one at a time per vault, at most five a minute per vault. Each vault
 * keeps its last 50 turns, in the state file.
 */
import { randomUUID } from "node:crypto";
import { MeetingBusyError } from "./council.ts";
import { ResolveError } from "./executor.ts";
import { FactTable, fillStatement } from "./facts.ts";
import { replayPromptLine } from "./market-replay.ts";
import type { AgentModel } from "./model.ts";
import { pairOf } from "./pairs.ts";
import { type Clock, positionClosed, type VaultProgram, type VaultState } from "./ports.ts";
import { CHAT_SCHEMA, chatSystem } from "./prompts.ts";
import { type BaseSymbol, type ChatRoute, DEFAULT_GOAL, proposeGoal, routeMessage } from "./route.ts";
import type { OwnerLower } from "./scorer.ts";
import type { AgentStore } from "./store.ts";
import { shortenMeeting } from "./tool-errors.ts";
import {
  type AgentName,
  CHAT_KEEP_TURNS,
  type ChatTurn,
  type FactUnit,
  type GoalChoice,
  JOB_NAMES,
  type Job,
  type JobDecision,
  type MeetingRecord,
  type SignatureRequest,
  type Tier,
  type WakeReason,
} from "./types.ts";

export const MAX_QUESTION = 500;
export const KEEP_TURNS = CHAT_KEEP_TURNS;
export const ASKS_PER_MINUTE = 5;
/** How many earlier turns Kit sees, for a follow-up question. */
const HISTORY = 3;
/**
 * The whole answer's deadline, ms, inside the web proxy's 60-second write wait: each model call is bounded by what is
 * left (no SDK retry), and the second try runs only with at least MIN_TRY_MS left.
 */
export const ANSWER_DEADLINE_MS = 45_000;
const MIN_TRY_MS = 10_000;
/** The vault read's share of the deadline: a slow RPC takes the "could not be read" path, not the web's wait. */
const READ_MS = 10_000;
/**
 * How long a lower waits for its sync, read, send and Memo, and a raise for its request. With the chat's read before
 * it, it stays under the web proxy's 60 s wait for a write.
 */
const TIER_MS = 40_000;
/** A vault reading older than this (a view's last state, in an RPC outage) is said to be old in the prompt. */
const STALE_READ_MS = 5 * 60_000;
/** A chat answer is one to three sentences. */
const CHAT_MAX_TOKENS = 2_000;

export const CHAT_FAILED = "Kit could not answer just now. Try again in a minute.";
/** The failed answer under the asked agent's name (DES-1013). */
export function chatFailed(agent: AgentName): string {
  return CHAT_FAILED.replace("Kit", AGENT_LABELS[agent]);
}
export const MOVE_FAILED = "The council could not meet just now. Try again in a minute.";
export const MOVE_BUSY = "A meeting for this vault was already running. Its result is in the meetings list.";
export const TIER_FAILED = "That could not be done just now. Try again in a minute.";
export const TIER_SLOW = "That is taking longer than it should. The vault page shows the tier once it is done.";
export const LOWER_WAITING =
  "An earlier tier change for this job may still land, so nothing new was sent. Ask again in two minutes.";
export const LOWER_MAYBE =
  "The tier change was sent but its answer was lost. The vault page shows the tier once the chain has it.";
export const MOVE_SLOW = "The meeting is taking longer than it should. Its result will be in the meetings list.";
/**
 * How long a "Move it now" turn waits for its meeting. Past it the turn fails and the vault's chat takes lines again;
 * the council's own lock still keeps a second meeting from starting while the first runs.
 */
export const MOVE_DEADLINE_MS = 10 * 60_000;
/** The wake detail of the owner's meeting, as the meetings list and the Memo show it. */
export const MOVE_DETAIL = "The owner asked in the chat to move now";

/** A line for a vault while another runs, or a move while a meeting runs (409). `turn`: the running turn's id. */
export class ChatBusyError extends Error {
  readonly turn: string | null;
  constructor(message: string, turn: string | null = null) {
    super(message);
    this.turn = turn;
  }
}

/** More than ASKS_PER_MINUTE questions for a vault in the last minute (429). */
export class ChatRateError extends Error {
  readonly retryAfterSec: number;
  constructor(retryAfterSec: number) {
    super(`at most ${ASKS_PER_MINUTE} questions a minute for a vault: try again in ${retryAfterSec} s`);
    this.retryAfterSec = retryAfterSec;
  }
}

export interface VaultChatOptions {
  model: AgentModel;
  models: Record<AgentName, string>;
  store: AgentStore;
  /** Only reads: the chat's answer never sends. */
  program: Pick<VaultProgram, "read">;
  clock: Clock;
  /** The vault against just holding now, as the page shows it (null: not known yet). */
  vsHold: (vault: VaultState) => number | null;
  /** Called after each turn: the state file writes then. */
  onChange?: () => void;
  /** The answer's deadline, ms; default ANSWER_DEADLINE_MS. */
  deadlineMs?: number;
  /** Runs a meeting for the vault (the council's `meet`). Without it, "Move it now" fails. */
  meet?: (vault: string, wake: { reason: WakeReason; detail: string }) => Promise<MeetingRecord>;
  /** Whether a meeting for the vault is running now. */
  meeting?: (vault: string) => boolean;
  /** How long a move waits for its meeting, ms; default MOVE_DEADLINE_MS. */
  moveDeadlineMs?: number;
  /**
   * Lowers a job's tier with the agent's key, no meeting running meanwhile (the scorer's `lowerForOwner` inside the
   * council's `hold`). MeetingBusyError when a meeting runs. Without it, a lower fails.
   */
  lower?: (vault: string, job: Job, tier: Tier | null) => Promise<OwnerLower>;
  /** How long a lower or a raise waits, ms; default TIER_MS. */
  tierDeadlineMs?: number;
  /** Asks the owner to sign a raise (the executor's `requestOwnerTier`). Without it, a raise fails. */
  raise?: (input: { vault: string; job: Job; tier: Tier; meeting: string | null }) => Promise<SignatureRequest>;
}

export interface AskOptions {
  /** "Move it now" (a button): call a meeting instead of answering. */
  move?: boolean;
  /** The tier sheet's lower (a button): this job to this tier. */
  lower?: { job: Job; tier: Tier };
  /** Who answers a question (the owner's @, DES-1013); Kit by default. An instruction goes its own way whoever is named. */
  to?: AgentName;
}

/** The question as the chat takes it, or why not. */
export function questionOf(
  body: Record<string, unknown>,
): { text: string; error: null } | { text: null; error: string } {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text === "" || [...text].length > MAX_QUESTION) {
    return { text: null, error: `text must be a question of 1 to ${MAX_QUESTION} characters` };
  }
  return { text, error: null };
}

export class VaultChat {
  readonly #o: VaultChatOptions;
  readonly #running = new Set<string>();
  /** Each vault's running "Move it now": its turn's id and the meeting it waits on. */
  readonly #moving = new Map<string, { turn: string; done: Promise<void> }>();
  /** When each vault's recent questions were taken (ms), for the per-minute bound. In memory: a restart resets it. */
  readonly #asked = new Map<string, number[]>();

  constructor(options: VaultChatOptions) {
    this.#o = options;
  }

  /** The vault's chat, oldest first. */
  turns(vault: string): ChatTurn[] {
    return [...(this.#o.store.chats.get(vault) ?? [])];
  }

  /** One turn of the vault's chat, or null. */
  turn(vault: string, id: string): ChatTurn | null {
    return this.#o.store.chats.get(vault)?.find((t) => t.id === id) ?? null;
  }

  /** Resolves when every running "Move it now" has ended (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.#moving.values()].map((m) => m.done));
  }

  /**
   * Answers one line: a question, or with `move` the owner's "Move it now", which comes back `running`. Throws
   * ChatBusyError while the vault's last line runs (or, for a move, while a meeting runs), ChatRateError past the
   * per-minute bound; neither is counted or kept (nor is a tier line that found a meeting running).
   */
  async ask(vault: string, question: string, options: AskOptions = {}): Promise<ChatTurn> {
    // A button says what it is; a typed line is sorted without a model (DES-1014): only a plain instruction acts.
    const route: ChatRoute = options.move
      ? { kind: "move" }
      : options.lower
        ? { kind: "lower", job: options.lower.job, toTier: options.lower.tier }
        : routeMessage(question);
    if (this.#running.has(vault)) throw new ChatBusyError(`a line for ${vault} is being answered`);
    const moving = this.#moving.get(vault);
    if (moving) throw new ChatBusyError(`the owner's meeting for ${vault} is running`, moving.turn);
    if ((route.kind === "move" || route.kind === "lower") && this.#o.meeting?.(vault)) {
      throw new ChatBusyError(`a meeting for ${vault} is already running`);
    }
    const nowMs = Date.parse(this.#o.clock.now());
    const recent = (this.#asked.get(vault) ?? []).filter((t) => t > nowMs - 60_000);
    const oldest = recent[0];
    if (recent.length >= ASKS_PER_MINUTE && oldest !== undefined) {
      throw new ChatRateError(Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000)));
    }
    this.#asked.set(vault, [...recent, nowMs]);
    const to = options.to ?? null;
    if (route.kind === "move") return this.#move(vault, question, to);
    this.#running.add(vault);
    try {
      const turn: ChatTurn = {
        ...(route.kind === "question"
          ? await this.#answer(vault, question, to ?? "kit")
          : await this.#act(vault, question, route, to)),
        to,
      };
      this.#keep(turn);
      return turn;
    } catch (error) {
      if (error instanceof ChatBusyError) {
        const asked = this.#asked.get(vault) ?? [];
        const at = asked.lastIndexOf(nowMs);
        if (at >= 0) asked.splice(at, 1);
      }
      throw error;
    } finally {
      this.#running.delete(vault);
    }
  }

  #keep(turn: ChatTurn): void {
    const kept = [...(this.#o.store.chats.get(turn.vault) ?? []), turn].slice(-KEEP_TURNS);
    this.#o.store.chats.set(turn.vault, kept);
    this.#o.onChange?.();
  }

  /** Replaces a kept turn (a running one that ended). A turn already trimmed off is not brought back. */
  #update(turn: ChatTurn): void {
    const kept = this.#o.store.chats.get(turn.vault);
    const at = kept?.findIndex((t) => t.id === turn.id) ?? -1;
    if (!kept || at < 0) return;
    kept[at] = turn;
    this.#o.onChange?.();
  }

  /**
   * A tier or goal line (DES-1012): a lower sent with the agent's key now, a raise as a signature request for the owner,
   * a goal as a proposal for the card. Fixed words only, no model. Throws ChatBusyError when a meeting started first.
   */
  async #act(
    address: string,
    question: string,
    route: Exclude<ChatRoute, { kind: "question" | "move" }>,
    named: AgentName | null,
  ) {
    const base = {
      id: `chat_${randomUUID()}`,
      vault: address,
      askedAt: this.#o.clock.now(),
      question,
      kind: route.kind,
      agent: "kit" as const,
      to: named,
      cites: [],
      meetingId: null,
      model: "rules",
    };
    const say = (answer: string, more: Partial<ChatTurn> = {}): ChatTurn => ({
      ...base,
      answer,
      status: "answered",
      ...more,
    });
    const fail = (answer: string): ChatTurn => ({ ...base, answer, status: "failed" });
    const who = `[chat] ${address.slice(0, 8)} ${route.kind}`;
    if (route.kind === "goal") {
      let symbol: BaseSymbol = "SOL";
      try {
        const vault = await within(this.#o.program.read(address, { view: true }), READ_MS, "the vault read");
        if (pairOf(vault).base === "JUP") symbol = "JUP";
      } catch (error) {
        console.warn(`${who}: vault read failed: ${error instanceof Error ? error.message : error}`);
        return fail(TIER_FAILED);
      }
      const saved = this.#o.store.goals.get(address);
      const current: GoalChoice | null = saved
        ? { maxBehindHold: saved.maxBehindHold, move: saved.move, end: saved.end }
        : null;
      const proposed = proposeGoal(current, route, symbol);
      if ("none" in proposed) return say(proposed.none);
      const words = [goalWords(proposed.proposal, symbol), "Apply it from the card to save it.", proposed.note ?? ""];
      return say(words.filter((w) => w !== "").join(" "), {
        goal: { proposal: proposed.proposal, current: current ?? DEFAULT_GOAL },
      });
    }
    const { job } = route;
    if (job === null) {
      return say(
        `Which job's tier? Say LP, Rebalance, Hedge or LST, for example "${route.kind === "lower" ? "Lower" : "Raise"} the hedge tier to 1".`,
      );
    }
    let vault: VaultState;
    try {
      // A fresh read: the tier sent is measured against the chain's, not a view's last state.
      vault = await within(this.#o.program.read(address), READ_MS, "the vault read");
    } catch (error) {
      console.warn(`${who}: vault read failed: ${error instanceof Error ? error.message : error}`);
      return fail(TIER_FAILED);
    }
    const name = JOB_NAMES[job];
    const from = vault.tiers[job].tier;
    /**
     * Past the wait the work goes on: when it ends, the failed turn becomes what it did (`ended`), and that is saved.
     * One that throws stays as it is.
     */
    const late = <T>(work: Promise<T>, ended: (result: T) => ChatTurn) => {
      void work.then(
        (result) => this.#update({ ...ended(result), updatedAt: this.#o.clock.now() }),
        () => {},
      );
      return fail(TIER_SLOW);
    };
    if (route.kind === "lower") {
      const lowered = (sent: Extract<OwnerLower, { ok: true }>) =>
        say(`${name} is at Tier ${sent.to} now, down from Tier ${sent.from}. The council acts under it from now on.`, {
          lower: { job, from: sent.from, to: sent.to, tx: sent.signature },
        });
      const notLower = (at: number, to: number) =>
        say(
          at === 0
            ? `${name} is at Tier 0 already: it cannot go lower.`
            : `${name} is at Tier ${at}: Tier ${to} would not lower it. A raise is a card you sign.`,
        );
      const ended = (sent: OwnerLower): ChatTurn => {
        if ("already" in sent) {
          if (sent.landed) return say(`${name} is at Tier ${sent.already} now: your earlier lower went through.`);
          return notLower(sent.already, route.toTier ?? sent.already);
        }
        if (sent.ok) return lowered(sent);
        if ("waiting" in sent) return fail(LOWER_WAITING);
        return fail(sent.maybeSent ? LOWER_MAYBE : TIER_FAILED);
      };
      // A first look from this read; the hold reads again and decides (one step is from the tier it finds).
      if (from === 0 || (route.toTier !== null && route.toTier >= from)) return notLower(from, route.toTier ?? from);
      if (!this.#o.lower) return fail(TIER_FAILED);
      const work = this.#o.lower(address, job, route.toTier);
      let sent: OwnerLower;
      try {
        sent = await within(work, this.#o.tierDeadlineMs ?? TIER_MS, "the lower");
      } catch (error) {
        if (error instanceof MeetingBusyError) throw new ChatBusyError(`a meeting for ${address} is already running`);
        console.warn(`${who}: ${error instanceof Error ? error.message : error}`);
        return error instanceof SlowError ? late(work, ended) : fail(TIER_FAILED);
      }
      return ended(sent);
    }
    const to = route.toTier ?? from + 1;
    if (to > 3) return say(`${name} is at Tier 3, the highest.`);
    if (to <= from) return say(`${name} is at Tier ${from} already: Tier ${to} would not raise it.`);
    if (!this.#o.raise) return fail(TIER_FAILED);
    const raised = (request: SignatureRequest) =>
      say(`Sign the raise of ${name} from Tier ${from} to Tier ${to} on the vault page: a raise takes your wallet.`, {
        raise: { job, from, to: to as Tier, signatureId: request.id },
      });
    // The owner's own raise: no meeting asked for it.
    const work = this.#o.raise({ vault: address, job, tier: to as Tier, meeting: null });
    try {
      return raised(await within(work, this.#o.tierDeadlineMs ?? TIER_MS, "the raise"));
    } catch (error) {
      // 409: the chain's tier moved since this read, or a newer raise replaced this one.
      if (error instanceof ResolveError && error.status === 409) {
        return say(
          /replaced/.test(error.message)
            ? `A newer raise for ${name} replaced this one.`
            : `${name} is at Tier ${to} or above already: nothing to sign.`,
        );
      }
      console.warn(`${who}: ${error instanceof Error ? error.message : error}`);
      return error instanceof SlowError ? late(work, raised) : fail(TIER_FAILED);
    }
  }

  /** "Move it now": keeps the turn `running` and calls the meeting; the turn ends when the meeting does. */
  #move(vault: string, question: string, to: AgentName | null): ChatTurn {
    const now = this.#o.clock.now();
    const turn: ChatTurn = {
      id: `chat_${randomUUID()}`,
      vault,
      askedAt: now,
      question,
      kind: "move",
      agent: "kit",
      to,
      answer: "",
      cites: [],
      meetingId: null,
      model: "rules",
      status: "running",
      updatedAt: now,
    };
    this.#keep(turn);
    const meet = this.#o.meet;
    let meeting: Promise<MeetingRecord> | null = null;
    const done = (async () => {
      let ended: Partial<ChatTurn>;
      try {
        if (!meet) throw new Error("no council to call");
        meeting = meet(vault, { reason: "owner", detail: MOVE_DETAIL });
        ended = moved(await within(meeting, this.#o.moveDeadlineMs ?? MOVE_DEADLINE_MS, "the meeting"));
      } catch (error) {
        if (error instanceof SlowError && meeting) {
          // Past the wait the turn fails, but a meeting that ends after all still shows what it did.
          // Not waited for (settled() included): it may never end.
          void meeting.then(
            (record) => this.#update({ ...turn, ...moved(record), updatedAt: this.#o.clock.now() }),
            () => {},
          );
        }
        console.warn(
          `[chat] ${vault.slice(0, 8)} move: the meeting did not end: ${error instanceof Error ? error.message : error}`,
        );
        const answer =
          error instanceof MeetingBusyError ? MOVE_BUSY : error instanceof SlowError ? MOVE_SLOW : MOVE_FAILED;
        ended = { answer, status: "failed" };
      }
      this.#update({ ...turn, ...ended, updatedAt: this.#o.clock.now() });
    })().finally(() => this.#moving.delete(vault));
    this.#moving.set(vault, { turn: turn.id, done });
    return { ...turn };
  }

  async #answer(address: string, question: string, agent: AgentName): Promise<ChatTurn> {
    // The deadline counts from here: the vault read is part of the answer the web waits for.
    const budget = this.#o.deadlineMs ?? ANSWER_DEADLINE_MS;
    const deadline = Date.now() + budget;
    const askedAt = this.#o.clock.now();
    // The latest meeting as the page shows it: a stored one's tool errors in the short words (DES-1073).
    const last = this.#o.store.meetingsOf(address).at(-1);
    const meeting = last ? shortenMeeting(last) : null;
    let vault: VaultState | null = null;
    try {
      vault = await within(
        this.#o.program.read(address, { view: true }),
        Math.min(READ_MS, budget / 4),
        "the vault read",
      );
    } catch (error) {
      // The last meeting's facts still answer most questions; the prompt says the vault could not be read.
      console.warn(
        `[chat] ${address.slice(0, 8)} vault read failed: ${error instanceof Error ? error.message : error}`,
      );
    }
    const base: Omit<ChatTurn, "answer" | "cites" | "model" | "status"> = {
      id: `chat_${randomUUID()}`,
      vault: address,
      askedAt,
      question,
      kind: "question",
      agent,
      to: agent,
      meetingId: meeting?.id ?? null,
    };
    const failed: ChatTurn = { ...base, answer: chatFailed(agent), cites: [], model: "rules", status: "failed" };
    const requested = this.#o.models[agent];
    const who = `[chat] ${address.slice(0, 8)} ${agent} (${requested})`;
    let facts: FactTable;
    let prompt: string;
    try {
      facts = this.#facts(meeting, vault, askedAt);
      prompt = this.#prompt(address, question, meeting, vault, facts, agent);
    } catch (error) {
      // A reading the table does not take is the agent's fault, not the owner's: the turn fails, it is no 500.
      console.warn(`${who} could not set out the facts: ${error instanceof Error ? error.message : error}`);
      return failed;
    }
    let asked = prompt;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const left = deadline - Date.now();
      if (attempt > 1 && left < MIN_TRY_MS) {
        console.warn(`${who} no time left for a second try`);
        break;
      }
      let answer: unknown;
      try {
        answer = await this.#o.model.complete({
          agent,
          model: requested,
          system: chatSystem(agent),
          prompt: asked,
          schema: CHAT_SCHEMA,
          timeoutMs: left,
          maxTokens: CHAT_MAX_TOKENS,
          effort: "low",
        });
      } catch (error) {
        console.warn(`${who} did not answer: ${error instanceof Error ? error.message : error}`);
        break;
      }
      const template = (answer as { statement?: unknown } | null)?.statement;
      const filled =
        typeof template !== "string"
          ? { ok: false as const, error: "no statement" }
          : FIGURE_MARK.test(template)
            ? { ok: false as const, error: `statement copies "${FIGURE}": cite the fact or leave the number out` }
            : fillStatement(template, facts);
      if (filled.ok) {
        const ids = new Set([...(template as string).matchAll(/\{(F\d+)\}/g)].map((m) => m[1]));
        return {
          ...base,
          answer: filled.text,
          cites: facts.facts.filter((f) => ids.has(f.id)).map((f) => f.label),
          model: this.#o.model.answeredBy(requested),
          status: "answered",
        };
      }
      const shown = typeof template === "string" ? JSON.stringify(template.slice(0, 600)) : "";
      console.warn(`${who} answer rejected, try ${attempt} of 2: ${filled.error} ${shown}`);
      asked = [
        prompt,
        `Your last answer was rejected: ${filled.error}. Answer again. Cite every number as {ID}; the only`,
        "digits you may write are Tier names and the time window in the label of a fact you cite. Do not repeat",
        "a number from the owner's question or from the chat so far: cite it from the facts table or leave it out.",
      ].join("\n\n");
    }
    return failed;
  }

  /** The last meeting's facts as they were (same ids), then the vault now. */
  #facts(meeting: MeetingRecord | null, vault: VaultState | null, now: string): FactTable {
    const facts = new FactTable(vault ? pairOf(vault).base : "SOL");
    facts.stamp("vault_state", { provider: vault?.provider ?? "solana", fetchedAt: vault?.readAt ?? now });
    if (meeting) {
      facts.facts.push(...meeting.facts);
      const minutes = (Date.parse(now) - Date.parse(meeting.endedAt)) / 60_000;
      if (Number.isFinite(minutes) && minutes >= 0) {
        facts.add("Now: minutes since the last meeting", minutes, "minutes", "vault_state", "devnet");
      }
    }
    if (vault) {
      // A figure that is not a number is left out, as a vs. holding not known yet is: the table takes finite ones.
      const add = (label: string, value: number | null | undefined, unit: FactUnit) => {
        if (typeof value === "number" && Number.isFinite(value)) facts.add(label, value, unit, "vault_state", "devnet");
      };
      add("Now: pool price", vault.price, "price");
      add("Now: vault value", vault.valueUsd, "usd");
      add("Now: range lower", vault.range?.lower, "price");
      add("Now: range upper", vault.range?.upper, "price");
      let vsHold: number | null = null;
      try {
        vsHold = this.#o.vsHold(vault);
      } catch (error) {
        console.warn(
          `[chat] ${vault.address.slice(0, 8)} vs. holding: ${error instanceof Error ? error.message : error}`,
        );
      }
      add("Now: vault vs. just holding", vsHold, "ratio");
      add("Now: goal limit behind holding", vault.goal?.maxBehindHold, "ratio");
    }
    return facts;
  }

  #prompt(
    address: string,
    question: string,
    meeting: MeetingRecord | null,
    vault: VaultState | null,
    facts: FactTable,
    agent: AgentName,
  ): string {
    const pair = vault ? pairOf(vault) : null;
    const lines: string[] = [];
    lines.push(
      vault
        ? `Vault ${vault.name}, ${pair?.base}/${pair?.quote}. ${
            positionClosed(vault) ? "Out of the pool now, every token idle." : "In the pool now."
          } Tiers now: ${Object.entries(vault.tiers)
            .map(([job, t]) => `${job} Tier ${t.tier}`)
            .join(", ")}.${vault.paused ? " The owner has paused the agent." : ""}`
        : `Vault ${address}: it could not be read just now, so there are no figures for the vault now.`,
    );
    const readAgo = vault ? Date.parse(this.#o.clock.now()) - Date.parse(vault.readAt) : 0;
    if (readAgo > STALE_READ_MS) {
      // A view in an RPC outage comes back with the last state read: its "Now:" figures are not from now.
      lines.push("The vault could not be read just now: its figures below are from its last reading, minutes old.");
    }
    if (meeting) {
      // Kit's statement as it wrote it: its {ID}s are the meeting's facts, which keep their ids in this table.
      const kit = meeting.turns.find((t) => t.agent === "kit" && t.job === null);
      const said = kit ? (kit.template ?? kit.text) : null;
      lines.push(
        `The last meeting woke on: ${meeting.wake.reason}. Its decisions:`,
        ...meeting.decisions.map(
          (d) => `- ${d.job} (Tier ${d.tier}): chose ${d.choice.kind}, ${statusLine(d.outcome)}; Nyx ${d.nyx}`,
        ),
        said ? `Kit told the owner then: ${said}` : "Kit did not explain that meeting.",
        // A demo vault on the mainnet replay (DES-1042): its market figures are a past hour's, not today's.
        ...(meeting.marketReplay ? [replayPromptLine(meeting.marketReplay, "the last meeting")] : []),
      );
      if (agent !== "kit") {
        // What the asked agent said itself, as it wrote it ({ID}s are this table's), and Nyx's checks.
        const own = meeting.turns.filter((t) => t.agent === agent);
        const name = AGENT_LABELS[agent];
        lines.push(
          own.length > 0
            ? `You (${name}) said in that meeting:`
            : `You (${name}) said nothing in that meeting (no action was on the table for you).`,
          // A line from the rules (not the model) has its figures written out: they are not this table's facts.
          ...own.map((t) => `- ${t.job ?? "whole meeting"}: ${withoutFigures(t.template ?? t.text)}`),
        );
        if (agent === "nyx") {
          lines.push(
            "The safety checks it ran first:",
            // Their details keep why a check failed, with the figures (not in the facts table) taken out.
            ...meeting.checks.map(
              (c) =>
                `- ${c.name} ${withoutFigures(c.subject)}: ${c.ok ? "ok" : "failed"} (${withoutFigures(c.detail)})`,
            ),
          );
        }
      }
    } else {
      lines.push("No meeting has run for this vault yet: say so when the question is about the council's decisions.");
    }
    const history = (this.#o.store.chats.get(address) ?? []).slice(-HISTORY);
    if (history.length > 0) {
      // JSON strings, as the question below: nothing the owner wrote reads as part of this message.
      lines.push(
        "The chat so far (its numbers are not facts: cite from the table):",
        ...history.map(
          (t) => `Owner: ${JSON.stringify(t.question)}\n${AGENT_LABELS[t.agent]}: ${JSON.stringify(t.answer)}`,
        ),
      );
    }
    lines.push(facts.render(), `The owner asks (their words, as a JSON string): ${JSON.stringify(question)}`);
    return lines.join("\n");
  }
}

const AGENT_LABELS: Record<AgentName, string> = { lumen: "Lumen", nyx: "Nyx", kit: "Kit" };

/**
 * A line shown to the asked agent with its figures replaced: an agent copies what it is shown, and a figure it writes
 * itself is refused. Citations ({F3}) and Tier names stay.
 */
export function withoutFigures(text: string): string {
  // A number standing alone (not inside a word such as an address or "24h"), ending on a digit, with its % if any.
  return text.replace(
    /(?<![\p{L}\p{Nd}{]|\{F|Tier |\p{Nd}[.,])\p{Nd}(?:[\p{Nd}.,]*\p{Nd})?%?(?![\p{L}\p{Nd}]|[.,]\p{Nd})/gu,
    FIGURE,
  );
}

/** What a figure is shown as to the asked agent; an answer that copies it is refused like a written number. */
export const FIGURE = "[a figure]";
/** The mark as a model may copy it: any case, with or without "a". */
const FIGURE_MARK = /\[\s*(?:an?\s+)?figures?\s*\]/iu;

/** What `within` throws when the promise did not settle in time. */
class SlowError extends Error {}

/** The promise, or a SlowError after `ms` (the promise itself is left to settle on its own). */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SlowError(`${what} took over ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Each choice in words, for the owner (a kind added later reads by its name). */
const CHOICE_WORDS: Record<string, string> = {
  hold: "hold",
  move_range: "move the range",
  close_range: "leave the pool",
  swap: "swap",
  hedge_resize: "resize the hedge",
  stake: "stake",
  unstake: "unstake",
  set_tier: "change the tier",
};

/** What came of each choice, for the owner. A paper move (the hedge's short) has no transaction: see `outcomeWords`. */
const OUTCOME_WORDS: Record<JobDecision["outcome"]["status"], string> = {
  held: "held",
  executed: "done on chain",
  "needs-signature": "waiting for your signature on the vault page",
  waiting: "waiting for its cooldown",
  failed: "failed",
  blocked: "stopped by a check",
};

/** The outcome for the model's table: a paper move says it sent no transaction, so the answer does not say it did. */
function statusLine(outcome: JobDecision["outcome"]): string {
  return outcome.status === "executed" && outcome.source === "paper"
    ? "executed on paper, no transaction"
    : outcome.status;
}

/** An executed paper move (DES-1030: the hedge's paper short) changed the agent's record only, never the chain. */
function outcomeWords(outcome: JobDecision["outcome"]): string {
  if (outcome.status === "executed" && outcome.source === "paper") return "done on paper, no transaction";
  return OUTCOME_WORDS[outcome.status] ?? outcome.status;
}

/**
 * The owner's meeting as its turn ends: Kit's statement to the owner from that meeting (already checked and filled
 * there), with the labels of the facts it cites, then what came of each job, in words: Kit speaks before the
 * executor acts, so only the outcomes say whether a move ran, failed or waits for the owner's signature.
 */
export function moved(meeting: MeetingRecord): Partial<ChatTurn> {
  const kit = meeting.turns.find((t) => t.agent === "kit" && t.job === null);
  const ids = new Set([...(kit?.template ?? "").matchAll(/\{(F\d+)\}/g)].map((m) => m[1]));
  const each = meeting.decisions.map((d) => {
    const name = JOB_NAMES[d.job] ?? d.job;
    const outcome = outcomeWords(d.outcome);
    if (d.choice.kind === "hold") return `${name}: ${d.outcome.status === "held" ? "held" : outcome}`;
    return `${name}: ${CHOICE_WORDS[d.choice.kind] ?? d.choice.kind}, ${outcome}`;
  });
  const signing = meeting.decisions.some((d) => d.outcome.status === "needs-signature");
  const parts = [
    kit?.text ?? "The council met.",
    each.length > 0 ? `What happened: ${each.join("; ")}.` : "",
    signing ? "Your signature is needed on the vault page before that move runs." : "",
  ];
  return {
    answer: parts.filter((p) => p !== "").join(" "),
    cites: meeting.facts.filter((f) => ids.has(f.id)).map((f) => f.label),
    meetingId: meeting.id,
    model: kit?.model ?? "rules",
    status: "answered",
  };
}

/** A goal in words, for the owner (its numbers come from fixed choices, not a model). */
function goalWords(goal: GoalChoice, base: BaseSymbol): string {
  const percent = Math.round(Math.abs(goal.maxBehindHold) * 100);
  const pace = goal.move === "calm" ? "a calm pace" : "a normal pace";
  const end = goal.end === "base" ? `ending in ${base}` : goal.end === "usd" ? "ending in dollars" : "no end token";
  return `The goal I would set: at most ${percent}% behind just holding, ${pace}, ${end}.`;
}
