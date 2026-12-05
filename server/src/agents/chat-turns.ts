/**
 * The owner's chat as turns (DES-828), for the chat route: one line from the council screen (DES-830) goes to the live
 * council and its answer is kept as a turn the screen reads back.
 *
 *   question    Kit answers from the last meeting (one model call), or the agent the owner addressed with "@"
 *               (`to`: Lumen or Nyx) while the other two stay quiet
 *   lower-tier  the council's `lower_tier`: the scorer sends `lowerTierForOwner` at once (one transaction)
 *   raise-tier  not sent anywhere: the answer names the tier, and the owner raises it from the screen's card with the
 *               scorer's `setTier` (GET /scorer/raise, then POST /scorer/owner-tier). The council's own raise would
 *               open an executor signature request the card never shows.
 *   action      "move now": a meeting on the vault's latest pool snapshot, in the vault's turn (a woken meeting for
 *               the same vault waits, and so does this one), scored like a woken vault's. With Claude and the HCS log
 *               it takes minutes, so the route answers before it ends and the screen asks again by the turn's id.
 *
 *   goal        "Be careful this week", "Stack HBAR": no model, nothing sent. The turn carries a goal one step more
 *               careful than the vault's current one (`goal.proposal`), which the owner applies from the card with
 *               POST /goal (DES-932). A proposal never loosens the current goal (`goalLoosens` is empty).
 *
 * Turns live in memory (the latest `keep`); the owner's words are not kept in them or logged.
 */
import { randomUUID } from "node:crypto";
import {
  type AgentName,
  type CandidateId,
  CHAINS,
  type ChainKey,
  type DecisionAction,
  type DecisionRoute,
  GOAL_LOSS_LIMITS,
  type GoalLossLimit,
  type GoalRecord,
  goalLoosens,
  type Hex,
  isTier,
  type MeetingOutcome,
  type MeetingRecord,
  type PoolSnapshot,
  sameGoal,
  type Tier,
  type ToolCallRecord,
  type VaultGoal,
} from "@familiar/shared";
import { councilPaused, PAUSED_REPLY } from "../collector/chain.ts";
import { errorText } from "../executor/executor.ts";
import { type ChatRoute, routeMessage } from "./chat.ts";
import { decisionRef, type LiveCouncil, type VaultTurn } from "./live.ts";

export type ChatTurnKind = ChatRoute["kind"];

/** A goal wish placed on this chain's pool: the end token as the pool side it is. */
type GoalRoute = {
  kind: "goal";
  careful: boolean;
  endToken: "token0" | "token1" | null;
  /** The line named an end token this chain could not place. */
  unread: boolean;
};
type PlacedRoute = Exclude<ChatRoute, { kind: "goal" }> | GoalRoute;

/** What a meeting the chat opened decided, to match with its entry in the HCS log (`record.id`). */
export interface ChatMeeting {
  id: string;
  action: DecisionAction;
  candidate: CandidateId;
  route: DecisionRoute;
  outcome: MeetingOutcome;
  /** The decision's HCS ref (`<topic>@<first>-<last>`); null when the log is off or failed. */
  hcsRef: string | null;
}

export interface ChatTurn {
  /** `chat_<uuid>`. */
  id: string;
  chain: ChainKey;
  vault: Hex;
  kind: ChatTurnKind;
  /** The agent the owner addressed with "@", or null. It answers a question; any other kind is Kit's. */
  to: AgentName | null;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  /** The answer once the turn is done: the addressed agent's for a question, Kit's otherwise. */
  reply: { agent: AgentName; text: string } | null;
  /** lower-tier: the change the scorer sent (by owner). null when nothing changed (already that low). */
  tier: { from: Tier; to: Tier } | null;
  /** raise-tier: the raise the owner signs from the card. null when the target is not above the tier. */
  raise: { from: Tier; to: Tier } | null;
  /**
   * goal: the goal the line asked for, for the owner to apply from the card, and the one it replaces. null when there is
   * nothing to propose (already that careful, or goals are off on this server).
   */
  goal: { proposal: VaultGoal; previous: VaultGoal | null } | null;
  /** action: the meeting this turn opened. null when it did not meet (no position, no snapshot yet). */
  meeting: ChatMeeting | null;
  /** failed: why, first line, URLs cut to their origin. */
  error: string | null;
}

/**
 * One chat line, or the tier sheet's lower (`lowerTo`), which goes to the council as "Lower my tier to N.". A line may
 * name the agent it is for (`to`, the group chat's "@"); the tier sheet's lower is always Kit's.
 */
export type ChatInput = { chain: ChainKey; vault: Hex } & ({ text: string; to?: AgentName } | { lowerTo: Tier });

/** A chat the turns do not take: the status the route answers with. */
export class ChatRefused extends Error {
  readonly status: number;
  readonly turn: string | null;

  constructor(status: number, message: string, turn: string | null = null) {
    super(message);
    this.status = status;
    this.turn = turn;
  }
}

export interface ChatTurnsOptions {
  chat: LiveCouncil["chat"];
  exclusive: VaultTurn;
  vault: LiveCouncil["vault"];
  /** The chains the council is on. */
  chains: readonly ChainKey[];
  /** True for a vault the collector watches: only those meet, so only those chat. */
  watches(chain: ChainKey, vault: Hex): boolean;
  /** The vault's current goal (DES-932 `GoalBook.current`), for a goal line's proposal. Without it, goals are off. */
  goal?(chain: ChainKey, vault: Hex): GoalRecord | null;
  /**
   * The pool side of the chain's gas token (`LiveCouncil.stackToken`): "Stack HBAR" ends in it, "keep dollars" in the
   * other side. Without it (or null), a goal line's end token is not read.
   */
  stackToken?(chain: ChainKey): "token0" | "token1" | null;
  /** The pool's latest snapshot (the collector's). */
  snapshot(chain: ChainKey, poolId: Hex): PoolSnapshot | null;
  /**
   * Told as the owner's meeting starts, in the vault's turn, so the wake check's meeting gap counts it. What it returns
   * is called if the meeting fails, so a failed meeting does not hold back automatic wakes.
   */
  meetingStarted?(chain: ChainKey, vault: Hex): (() => void) | undefined;
  /** How long `send` waits for the turn before answering it still running. Default 20 s. */
  waitMs?: number;
  /** Turns running at once over every vault. Default 4. */
  maxRunning?: number;
  /** Turns kept to read back. Default 200. */
  keep?: number;
  now?: () => number;
  newId?: () => string;
  log?: (line: string) => void;
}

export const CHAT_TURN_ID = /^chat_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const kit = (text: string) => ({ agent: "kit" as AgentName, text });

export class ChatTurns {
  readonly #o: ChatTurnsOptions;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #log: (line: string) => void;
  readonly #turns = new Map<string, ChatTurn>();
  /** The running turn per vault, with the promise that settles when it ends. */
  readonly #running = new Map<string, { id: string; done: Promise<void> }>();
  #closed = false;

  constructor(options: ChatTurnsOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? (() => `chat_${randomUUID()}`);
    this.#log = options.log ?? ((line) => console.log(line));
  }

  /**
   * Starts a turn and waits up to `waitMs` for it. The returned copy is `running` when it is not done by then. One turn
   * per vault at a time (409 with the running turn's id); a chain the council is off on is 409, an unwatched vault 404,
   * and 503 once `close` was called.
   */
  async send(input: ChatInput): Promise<ChatTurn> {
    const { chain, vault } = input;
    if (this.#closed) throw new ChatRefused(503, "the server is shutting down");
    if (!this.#o.chains.includes(chain)) throw new ChatRefused(409, `the council is not on for ${chain}`);
    if (!this.#o.watches(chain, vault)) {
      throw new ChatRefused(404, `${vault} is not a vault the server watches on ${chain}`);
    }
    const key = `${chain}:${vault.toLowerCase()}`;
    const busy = this.#running.get(key);
    if (busy) throw new ChatRefused(409, "this vault's last chat is still being answered", busy.id);
    const max = this.#o.maxRunning ?? 4;
    if (this.#running.size >= max) {
      throw new ChatRefused(429, `the council is answering ${this.#running.size} chats; try again shortly`);
    }
    const text = "lowerTo" in input ? `Lower my tier to ${input.lowerTo}.` : input.text;
    const to = "text" in input ? (input.to ?? null) : null;
    const route = this.#route(chain, text);
    const turn: ChatTurn = {
      id: this.#newId(),
      chain,
      vault,
      kind: route.kind,
      to,
      status: "running",
      startedAt: new Date(this.#now()).toISOString(),
      finishedAt: null,
      reply: null,
      tier: null,
      raise: null,
      goal: null,
      meeting: null,
      error: null,
    };
    this.#turns.set(turn.id, turn);
    this.#log(`[chat] ${chain} ${vault}: ${turn.id} ${turn.kind}${to ? ` @${to}` : ""}`);
    const done = this.#answer(turn, route, text).then(
      () => this.#finish(turn, "done", null),
      (error: unknown) => this.#finish(turn, "failed", errorText(error)),
    );
    this.#running.set(key, { id: turn.id, done });
    void done.then(() => {
      if (this.#running.get(key)?.id === turn.id) this.#running.delete(key);
      this.#trim();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.#o.waitMs ?? 20_000);
      }),
    ]);
    clearTimeout(timer);
    return structuredClone(turn);
  }

  /** A turn by id, as it stands now. */
  turn(id: string): ChatTurn | null {
    const turn = this.#turns.get(id);
    return turn ? structuredClone(turn) : null;
  }

  /** Settles once every running turn has ended. */
  async idle(): Promise<void> {
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  /**
   * Shutdown: refuses new turns from now on (503), then settles once the running ones have ended, so the HCS log can
   * close after it. `send` starts a turn without waiting between its checks and registering it, so none slips in.
   */
  close(): Promise<void> {
    this.#closed = true;
    return this.idle();
  }

  async #answer(turn: ChatTurn, route: PlacedRoute, text: string): Promise<void> {
    const { chain, vault } = turn;
    if (route.kind === "goal") {
      this.#proposeGoal(turn, route);
      return;
    }
    if (route.kind === "raise-tier") {
      const from = (await this.#o.vault(chain, vault)).tier;
      if (!isTier(from)) throw new Error(`the vault reports tier ${from}`);
      const to = route.toTier ?? from + 1;
      if (!isTier(to) || to <= from) {
        turn.reply = kit(
          from === 3 ? "The vault is already at Tier 3." : `Tier ${to} is not above the current Tier ${from}.`,
        );
        return;
      }
      turn.raise = { from, to };
      turn.reply = kit(`Raising to Tier ${to} gives the agents more room, so it needs your signature.`);
      return;
    }
    if (route.kind !== "action") {
      // A question is answered from the last meeting; while paused the owner hears that first. Lowering the tier needs no
      // agent, so it goes on. A vault that cannot be read is answered as before.
      const paused = route.kind === "question" && (await this.#o.vault(chain, vault).then(councilPaused, () => false));
      if (paused) {
        turn.reply = { agent: turn.to ?? "kit", text: PAUSED_REPLY };
        return;
      }
      // Only a question goes to the addressed agent; lowering the tier is Kit's whoever the line names.
      const to = route.kind === "question" ? turn.to : null;
      this.#take(turn, await this.#o.chat({ chain, vault, text, ...(to ? { to } : {}) }));
      return;
    }
    // The vault and its pool are read in the vault's turn, after any meeting before this one has moved it.
    await this.#o.exclusive(chain, vault, async () => {
      const view = await this.#o.vault(chain, vault);
      if (councilPaused(view)) {
        turn.reply = kit(PAUSED_REPLY);
        return;
      }
      if (!view.hasRange) {
        turn.reply = kit("This vault has no position yet, so there is nothing to move.");
        return;
      }
      const snapshot = this.#o.snapshot(chain, view.poolId);
      if (!snapshot) {
        turn.reply = kit("The server has not read this vault's pool yet, so the council cannot meet. Try again soon.");
        return;
      }
      const context = {
        snapshot,
        preset: isTier(view.tierCeiling) ? view.tierCeiling : 0,
        widthTicks: view.tickUpper - view.tickLower,
      };
      const failed = this.#o.meetingStarted?.(chain, vault);
      let result: Awaited<ReturnType<LiveCouncil["chat"]>>;
      try {
        result = await this.#o.chat({ chain, vault, text, context });
      } catch (error) {
        failed?.();
        throw error;
      }
      this.#take(turn, result);
    });
  }

  /**
   * The line's route, with a goal wish read for this chain: "stack" and "keep" become the pool sides. "Stack ETH" on a
   * chain whose own token is HBAR names a token the pool does not hold, so its end token is not read.
   */
  #route(chain: ChainKey, text: string): PlacedRoute {
    const routed = routeMessage(text);
    if (routed.kind !== "goal") return routed;
    const side = this.#o.stackToken?.(chain) ?? null;
    const other = side === "token0" ? "token1" : "token0";
    const foreign = routed.named !== null && routed.named !== CHAINS[chain].nativeSymbol;
    const endToken = routed.end === null || side === null || foreign ? null : routed.end === "stack" ? side : other;
    return { kind: "goal", careful: routed.careful, endToken, unread: routed.end !== null && endToken === null };
  }

  /** A goal line: the goal it asks for, one step more careful than the current one, for the owner's card. */
  #proposeGoal(turn: ChatTurn, route: GoalRoute): void {
    if (!this.#o.goal) {
      turn.reply = kit("Goals are not on for this vault yet, so nothing changed.");
      return;
    }
    if (!route.careful && route.unread) {
      turn.reply = kit("That token is not one this vault's pool holds, so nothing changed.");
      return;
    }
    const previous = this.#o.goal(turn.chain, turn.vault)?.goal ?? null;
    const proposal = goalFor(previous, route);
    if (sameGoal(previous, proposal)) {
      turn.reply = kit("Your goal is already that careful, so there is nothing to change.");
      return;
    }
    // By construction a proposal only tightens; checked again so a later change to `goalFor` cannot loosen a goal.
    if (goalLoosens(previous, proposal).length > 0) throw new Error("a chat goal proposal must not loosen the goal");
    turn.goal = { proposal, previous };
    const unread = route.unread
      ? " That token is not one this vault's pool holds, so the end token stays as it is."
      : "";
    turn.reply = kit(
      `Here is what that changes.${unread} Apply it from the card when it looks right. A goal has no end date: it stays until you change it.`,
    );
  }

  #take(turn: ChatTurn, result: Awaited<ReturnType<LiveCouncil["chat"]>>): void {
    if (result.kind !== "action") {
      turn.reply = { agent: result.reply.agent, text: result.reply.text };
      if (result.kind === "lower-tier") turn.tier = lowered(result.toolCalls);
      return;
    }
    const meeting = result.meeting;
    const d = meeting.decision;
    turn.meeting = {
      id: meeting.id,
      action: d.action,
      candidate: d.candidate,
      route: d.route,
      outcome: meeting.outcome,
      hcsRef: decisionRef(meeting),
    };
    const said = meetingReply(meeting);
    turn.reply = said === null ? null : kit(said);
  }

  #finish(turn: ChatTurn, status: "done" | "failed", error: string | null): void {
    turn.status = status;
    turn.error = error;
    turn.finishedAt = new Date(this.#now()).toISOString();
    this.#log(`[chat] ${turn.chain} ${turn.vault}: ${turn.id} ${status}${error ? `: ${error}` : ""}`);
  }

  /** Drops the oldest ended turns past `keep`. */
  #trim(): void {
    const keep = this.#o.keep ?? 200;
    for (const [id, turn] of this.#turns) {
      if (this.#turns.size <= keep) return;
      if (turn.status !== "running") this.#turns.delete(id);
    }
  }
}

/** The tier change the council's `lower_tier` made, from its tool record. */
function lowered(calls: readonly ToolCallRecord[]): { from: Tier; to: Tier } | null {
  const output = calls.find((c) => c.tool === "lower_tier" && c.ok)?.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return null;
  const { from, to } = output as Record<string, unknown>;
  return isTier(from) && isTier(to) ? { from, to } : null;
}

/** What Kit told the owner after a meeting the chat opened (its `reply`), or Kit's statement when there was none. */
function meetingReply(meeting: MeetingRecord): string | null {
  const input = meeting.toolCalls.findLast((c) => c.tool === "reply")?.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { text } = input as Record<string, unknown>;
    if (typeof text === "string") return text;
  }
  return meeting.statements.findLast((s) => s.agent === "kit")?.text ?? null;
}

/** One step tighter than `limit` (the tightest stays); no limit yet is the middle one, "careful". */
function tighter(limit: GoalLossLimit | undefined): GoalLossLimit {
  if (limit === undefined) return GOAL_LOSS_LIMITS[1];
  const i = GOAL_LOSS_LIMITS.indexOf(limit);
  return GOAL_LOSS_LIMITS[Math.max(0, i - 1)] ?? limit;
}

/**
 * The goal a goal line asks for: "careful" tightens the loss limit one step and makes the pace calm; an end token
 * replaces the current one. The rest stays as it is (or the defaults, without a goal yet).
 */
export function goalFor(previous: VaultGoal | null, wish: { careful: boolean; endToken: "token0" | "token1" | null }) {
  const proposal: VaultGoal = {
    lossLimit: wish.careful ? tighter(previous?.lossLimit) : (previous?.lossLimit ?? GOAL_LOSS_LIMITS[1]),
    pace: wish.careful ? "calm" : (previous?.pace ?? "normal"),
    endToken: wish.endToken ?? previous?.endToken ?? "any",
  };
  return proposal;
}
