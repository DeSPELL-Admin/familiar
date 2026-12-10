/**
 * The vault page's chat (DES-1010): the vault's owner asks the council a question and Kit answers from the last
 * meeting's facts and decisions and the vault as it is now. Read-only: an answer never trades, moves a range, changes a
 * tier or wakes a meeting; asked to act, Kit says the council acts in its meetings and asks for the owner's signature.
 *
 * Numbers work as in a meeting: Kit cites them from a facts table as {ID} and never writes a digit, so an answer cannot
 * state a figure the agent did not read (`fillStatement`). An answer that does not check out is asked again once, then
 * the turn is `failed` with a fixed sentence. The owner check is the web's (a wallet-signed message, as for the goal).
 * Bounded: a question of at most 500 characters, one at a time per vault, at most five a minute per vault. Each vault
 * keeps its last 50 turns, in the state file.
 */
import { randomUUID } from "node:crypto";
import { FactTable, fillStatement } from "./facts.ts";
import type { AgentModel } from "./model.ts";
import { pairOf } from "./pairs.ts";
import { type Clock, positionClosed, type VaultProgram, type VaultState } from "./ports.ts";
import { CHAT_SCHEMA, CHAT_SYSTEM } from "./prompts.ts";
import type { AgentStore } from "./store.ts";
import type { AgentName, ChatTurn, MeetingRecord } from "./types.ts";

export const MAX_QUESTION = 500;
export const KEEP_TURNS = 50;
export const ASKS_PER_MINUTE = 5;
/** How many earlier turns Kit sees, for a follow-up question. */
const HISTORY = 3;

export const CHAT_FAILED = "Kit could not answer just now. Try again in a minute.";

/** A question for a vault whose last question is still being answered (409). */
export class ChatBusyError extends Error {}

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
  program: VaultProgram;
  clock: Clock;
  /** The vault against just holding now, as the page shows it (null: not known yet). */
  vsHold: (vault: VaultState) => number | null;
  /** Called after each turn: the state file writes then. */
  onChange?: () => void;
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
  /** When each vault's recent questions were taken (ms), for the per-minute bound. In memory: a restart resets it. */
  readonly #asked = new Map<string, number[]>();

  constructor(options: VaultChatOptions) {
    this.#o = options;
  }

  /** The vault's chat, oldest first. */
  turns(vault: string): ChatTurn[] {
    return [...(this.#o.store.chats.get(vault) ?? [])];
  }

  /**
   * Answers one question. Throws ChatBusyError while the vault's last question is being answered, ChatRateError past
   * the per-minute bound; neither is counted or kept.
   */
  async ask(vault: string, question: string): Promise<ChatTurn> {
    if (this.#running.has(vault)) throw new ChatBusyError(`a question for ${vault} is being answered`);
    const nowMs = Date.parse(this.#o.clock.now());
    const recent = (this.#asked.get(vault) ?? []).filter((t) => t > nowMs - 60_000);
    const oldest = recent[0];
    if (recent.length >= ASKS_PER_MINUTE && oldest !== undefined) {
      throw new ChatRateError(Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000)));
    }
    this.#asked.set(vault, [...recent, nowMs]);
    this.#running.add(vault);
    try {
      const turn = await this.#answer(vault, question);
      const kept = [...(this.#o.store.chats.get(vault) ?? []), turn].slice(-KEEP_TURNS);
      this.#o.store.chats.set(vault, kept);
      this.#o.onChange?.();
      return turn;
    } finally {
      this.#running.delete(vault);
    }
  }

  async #answer(address: string, question: string): Promise<ChatTurn> {
    const askedAt = this.#o.clock.now();
    const meeting = this.#o.store.meetingsOf(address).at(-1) ?? null;
    let vault: VaultState | null = null;
    try {
      vault = await this.#o.program.read(address, { view: true });
    } catch (error) {
      // The last meeting's facts still answer most questions; the prompt says the vault could not be read.
      console.warn(
        `[chat] ${address.slice(0, 8)} vault read failed: ${error instanceof Error ? error.message : error}`,
      );
    }
    const facts = this.#facts(meeting, vault, askedAt);
    const prompt = this.#prompt(address, question, meeting, vault, facts);
    const base: Omit<ChatTurn, "answer" | "cites" | "model" | "status"> = {
      id: `chat_${randomUUID()}`,
      vault: address,
      askedAt,
      question,
      agent: "kit",
      meetingId: meeting?.id ?? null,
    };
    const requested = this.#o.models.kit;
    const who = `[chat] ${address.slice(0, 8)} kit (${requested})`;
    let asked = prompt;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let answer: unknown;
      try {
        answer = await this.#o.model.complete({
          agent: "kit",
          model: requested,
          system: CHAT_SYSTEM,
          prompt: asked,
          schema: CHAT_SCHEMA,
        });
      } catch (error) {
        console.warn(`${who} did not answer: ${error instanceof Error ? error.message : error}`);
        break;
      }
      const template = (answer as { statement?: unknown } | null)?.statement;
      const filled =
        typeof template === "string" ? fillStatement(template, facts) : { ok: false as const, error: "no statement" };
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
        "digits you may write are Tier names and the time window in the label of a fact you cite.",
      ].join("\n\n");
    }
    return { ...base, answer: CHAT_FAILED, cites: [], model: "rules", status: "failed" };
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
      facts.add("Now: pool price", vault.price, "price", "vault_state", "devnet");
      facts.add("Now: vault value", vault.valueUsd, "usd", "vault_state", "devnet");
      facts.add("Now: range lower", vault.range.lower, "price", "vault_state", "devnet");
      facts.add("Now: range upper", vault.range.upper, "price", "vault_state", "devnet");
      const vsHold = this.#o.vsHold(vault);
      if (vsHold !== null) facts.add("Now: vault vs. just holding", vsHold, "ratio", "vault_state", "devnet");
      facts.add("Now: goal limit behind holding", vault.goal.maxBehindHold, "ratio", "vault_state", "devnet");
    }
    return facts;
  }

  #prompt(
    address: string,
    question: string,
    meeting: MeetingRecord | null,
    vault: VaultState | null,
    facts: FactTable,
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
    if (meeting) {
      const kit = meeting.turns.find((t) => t.agent === "kit" && t.job === null)?.text;
      lines.push(
        `The last meeting woke on: ${meeting.wake.detail}. Its decisions:`,
        ...meeting.decisions.map(
          (d) => `- ${d.job} (Tier ${d.tier}): chose ${d.choice.kind}, ${d.outcome.status}; Nyx ${d.nyx}`,
        ),
        kit ? `Kit told the owner then: ${kit}` : "Kit did not explain that meeting.",
      );
    } else {
      lines.push("No meeting has run for this vault yet: say so when the question is about the council's decisions.");
    }
    const history = (this.#o.store.chats.get(address) ?? []).slice(-HISTORY);
    if (history.length > 0) {
      lines.push("The chat so far:", ...history.map((t) => `Owner: ${t.question}\nKit: ${t.answer}`));
    }
    lines.push(facts.render(), "The owner asks (their words, between the lines):", "---", question, "---");
    return lines.join("\n");
  }
}
