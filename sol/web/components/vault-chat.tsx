"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import {
  type AskBody,
  askCouncil,
  type ChatAgent,
  type ChatJob,
  type ChatTurn,
  chatTurnOf,
  lineLength,
  waitForTurn,
} from "../lib/council-chat.ts";
import { explorerTx, isRejection } from "../lib/devnet-vault-client.ts";
import { ownerPost } from "../lib/owner-sign.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import {
  addressOf,
  askProblemText,
  type ChatTier,
  chatRefreshMs,
  chatRows,
  DEFAULT_GOAL,
  endedTurns,
  GOAL_POST_MS,
  GOAL_SIGN_MS,
  type GoalChoice,
  goalChoiceOf,
  goalRows,
  goalToApply,
  LOST_TEXT,
  lineProblem,
  type MissedLine,
  mergeTurns,
  opensMeeting,
  PUBLIC_NOTE,
  QUICK_QUESTIONS,
  type RequestState,
  sameGoal,
  TimedOut,
  tierAsk,
  vaultGoalOf,
  withTimeout,
} from "../lib/vault-chat.ts";
import { ENDPOINT, shortAddress, usePhantom } from "../lib/wallet.tsx";
import { AGENTS } from "./characters.tsx";
import { AgentMessage, CouncilDivider, Typing } from "./chat.tsx";
import { Composer } from "./composer.tsx";

/**
 * The vault's chat with the council (DES-1016): the turns so far, read from the agent again at the screen's pace
 * (every 3 s while one runs), and, for the vault's owner, the input that sends a line. The chat is public: anyone who
 * opens the vault reads it, without an input. `rows` go at the end of the vault's thread, `composer` under it.
 */
export function useVaultChat({
  vault,
  owner,
  every,
  requests,
  recheck,
  settled,
  goalNow,
  base,
}: {
  vault: string;
  /** The vault's owner; null until the agent knows the vault (the chat is not read before). */
  owner: string | null;
  every: number;
  /**
   * Where each signature request the screen has read stands, or null before they are read. A raise asked in the chat
   * links to its card unless the request is gone; one the screen hasn't read yet asks `recheck` to read them again.
   */
  requests: ReadonlyMap<string, RequestState> | null;
  recheck(): void;
  /** A turn that can change the vault (anything but a question) ended, sent here or seen running: read its cards. */
  settled(): void;
  /** The vault's goal now (the owner's or the agent's −3% default), or null before the vault is read. */
  goalNow: GoalChoice | null;
  /** The pool's base token ("SOL", "JUP"), for the goal card's "Stack SOL". */
  base: string;
}): {
  rows: ReactNode;
  composer: ReactNode;
  /** The tier sheet's change, sent as the owner's chat line; null when it went, otherwise why it didn't. */
  askTier(job: ChatJob, from: ChatTier, to: ChatTier): string | null;
} {
  const wallet = usePhantom();
  const [mine, setMine] = useState<ChatTurn[]>([]);
  // Lines that didn't reach the council, kept on this page only. The line being sent shows until the agent answers.
  const [missed, setMissed] = useState<MissedLine[]>([]);
  /** The line on its way, as typed, and who it names (that agent is shown typing). */
  const [asking, setAsking] = useState<{ question: string; to: ChatAgent | null } | null>(null);
  // Why the chat box kept the owner's line instead of sending it.
  const [hint, setHint] = useState<string | null>(null);
  const [pace, setPace] = useState(every);
  // Goal cards being applied (by turn id): Phantom asked, or why it didn't save.
  const [goals, setGoals] = useState<ReadonlyMap<string, GoalStep>>(new Map());
  // The goal the agent answered a save with, until the vault is read again (then the read is the goal now).
  const [saved, setSaved] = useState<GoalChoice | null>(null);
  const nowKey = goalNow ? `${goalNow.maxBehindHold}/${goalNow.move}/${goalNow.end}` : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new vault read replaces the saved answer
  useEffect(() => setSaved(null), [nowKey]);
  const goalIs = saved ?? goalNow;
  // One goal save at a time: a second card applied before the first is signed would be worked out from the old goal.
  const goalBusy = [...goals.values()].some((g) => g.state === "signing");
  // The same, before the next render shows it (two clicks in one frame).
  const goalSaving = useRef(false);
  const chat = useAgent<unknown[]>(owner ? `/vaults/${encodeURIComponent(vault)}/chat` : null, pace);
  // A read that fails, even right after a send, keeps the last good one on screen (useAgent).
  const read = chat.state === "ok" && Array.isArray(chat.data) ? chat.data.flatMap((x) => chatTurnOf(x) ?? []) : [];
  const turns = mergeTurns(read, mine);
  const want = chatRefreshMs(turns, every);
  // A turn that starts running is read every 3 s from now, not after the wait already set at the slower pace.
  const lastWant = useRef(want);
  useEffect(() => {
    const before = lastWant.current;
    lastWant.current = want;
    setPace(want);
    if (want < before) chat.reload();
  }, [want, chat.reload]);
  // A raise asked in the chat names a request the screen may not have read yet: read the requests again, once each.
  const rechecked = useRef(new Set<string>());
  const unread = turns.flatMap((t) =>
    t.raise && requests !== null && !requests.has(t.raise.signatureId) ? [t.raise.signatureId] : [],
  );
  const unreadKey = unread.join(" ");
  useEffect(() => {
    if (!unreadKey) return;
    const fresh = unreadKey.split(" ").filter((id) => !rechecked.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) rechecked.current.add(id);
    recheck();
  }, [unreadKey, recheck]);
  // A meeting the owner opened (a move: the only turn the agent leaves running) that ends, seen running on this screen,
  // from another tab or after a reload, reads the cards and meetings again at once, not at the next pace.
  const seenRunning = useRef(new Set<string>());
  const settledFor = useRef(new Set<string>());
  const settledNow = useRef(settled);
  settledNow.current = settled;
  const runningKey = turns.flatMap((t) => (t.kind !== "question" && t.status === "running" ? [t.id] : [])).join(" ");
  useEffect(() => {
    for (const id of runningKey.split(" ")) if (id) seenRunning.current.add(id);
  }, [runningKey]);
  const endedKey = endedTurns(turns, seenRunning.current, settledFor.current).join(" ");
  useEffect(() => {
    if (!endedKey) return;
    for (const id of endedKey.split(" ")) settledFor.current.add(id);
    settledNow.current();
  }, [endedKey]);
  const keys = useRef(0);
  // An answer that lands after the owner left the vault is dropped, and waiting on a running turn stops.
  const stop = useRef<AbortController | null>(null);
  useEffect(() => {
    const c = new AbortController();
    stop.current = c;
    return () => c.abort();
  }, []);

  // The page follows new lines while the reader is at the bottom, and always after the owner sends one. The chat's
  // first read is the starting point, so a vault opened on a long chat stays at its top (its signature cards).
  const answered = turns.filter((t) => t.status !== "running").length;
  const { follow } = useFollowBottom(
    turns.length * 2 + missed.length * 2 + answered + (asking ? 1 : 0),
    owner !== null && chat.state !== "loading",
  );

  const isOwner = wallet.address !== null && wallet.address === owner;
  const busy = asking !== null || turns.some((t) => t.status === "running");

  /** True when the line is on its way; false when the chat box should keep it (and `hint` says why). */
  function take(line: string): boolean {
    if (busy) return false;
    const { to, text } = addressOf(line);
    if (to && lineLength(text) < 1) {
      setHint(`Write your question after @${AGENTS[to].name}.`);
      return false;
    }
    const problem = lineProblem(text);
    const signMessage = wallet.signMessage;
    const address = wallet.address;
    if (problem || !signMessage || !address || lineLength(text) < 1) {
      setHint(problem ?? "Phantom can’t sign a message right now, so nothing was sent. Reconnect it and try again.");
      return false;
    }
    setHint(null);
    void send(
      line.trim(),
      { text, ...(opensMeeting(text) ? { move: true } : {}), ...(to ? { to } : {}) },
      to,
      address,
      signMessage,
    );
    return true;
  }

  function askTier(job: ChatJob, from: ChatTier, to: ChatTier): string | null {
    const ask = tierAsk(job, from, to);
    if (!ask) return "That is the tier already.";
    if (!isOwner) return "Only the vault’s owner changes its tiers.";
    if (busy) return "The council is still on your last message. Try again once it has answered.";
    const signMessage = wallet.signMessage;
    const address = wallet.address;
    if (!signMessage || !address) return "Phantom can’t sign a message right now. Reconnect it and try again.";
    void send(ask.text, ask, null, address, signMessage);
    return null;
  }

  /**
   * Apply on a goal card: one Phantom message signature saves the goal with the agent (no transaction). `goal` is the
   * card's change on top of the goal now (goalToApply), never the proposal as it was when the card was made.
   */
  async function applyGoal(id: string, goal: GoalChoice) {
    const signMessage = wallet.signMessage;
    const address = wallet.address;
    const set = (step: GoalStep | null) =>
      setGoals((m) => {
        const next = new Map(m);
        if (step) next.set(id, step);
        else next.delete(id);
        return next;
      });
    if (!signMessage || !address) {
      set({ state: "failed", text: "Phantom can’t sign a message right now. Reconnect it and try again." });
      return;
    }
    if (goalSaving.current) return;
    goalSaving.current = true;
    try {
      await saveGoal(goal, signMessage, address, set);
    } finally {
      goalSaving.current = false;
    }
  }

  async function saveGoal(
    goal: GoalChoice,
    signMessage: (message: Uint8Array) => Promise<Uint8Array>,
    address: string,
    set: (step: GoalStep | null) => void,
  ) {
    set({ state: "signing" });
    const signal = stop.current?.signal;
    // Only Phantom's own answer counts as the owner turning it down; a failure after the signature is the agent's.
    // Neither waits forever, so one card left in Phantom doesn't keep every card's Apply locked: a signature that comes
    // after the wait is dropped (nothing is sent), and a save the agent didn't answer in time is read back.
    let signed = false;
    let res: Response;
    try {
      res = await ownerPost(
        `/vaults/${encodeURIComponent(vault)}/goal`,
        goal,
        address,
        async (m) => {
          const sig = await withTimeout(signMessage(m), GOAL_SIGN_MS);
          signed = true;
          return sig;
        },
        (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(GOAL_POST_MS) }),
      );
    } catch (error) {
      if (signal?.aborted) return;
      if (signed) settled();
      set({
        state: "failed",
        text: signed
          ? error instanceof DOMException && error.name === "TimeoutError"
            ? "The agent didn’t answer in time. If the goal saved, this card says so once the vault is read again."
            : "The goal didn’t reach the agent. Try again."
          : error instanceof TimedOut
            ? "Phantom didn’t answer in time, so the goal isn’t saved. Try again."
            : isRejection(error)
              ? "No message signed, so the goal isn’t saved."
              : "Phantom couldn’t sign the message. Try again.",
      });
      return;
    }
    if (signal?.aborted) return;
    const json = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (!res.ok) {
      const why = typeof json?.error === "string" ? json.error : `HTTP ${res.status}`;
      set({ state: "failed", text: `The goal didn’t save (${why}).` });
      return;
    }
    set(null);
    setSaved(vaultGoalOf(json) ?? goal);
    settled();
  }

  /** `question` as the owner typed it shows until the agent answers; `body` is what is sent, `to` who shows typing. */
  async function send(
    question: string,
    body: AskBody,
    to: ChatAgent | null,
    address: string,
    signMessage: (m: Uint8Array) => Promise<Uint8Array>,
  ) {
    const signal = stop.current?.signal;
    const after = turns.at(-1)?.id ?? null;
    const miss = (text: string, turn: string | null = null) =>
      setMissed((xs) => [...xs, { key: keys.current++, after, question, text, turn }]);
    follow();
    setAsking({ question, to });
    // "Move it now" opens a meeting; a name goes with any line, as the owner wrote it (the agent answers commands as Kit).
    const r = await askCouncil({ vault, owner: address, signMessage, body });
    if (signal?.aborted) return;
    setAsking(null);
    if (!r.ok) {
      // 409: the turn already running shows from a read now. Any other refusal changed nothing to read.
      if (r.status === 409) chat.reload();
      miss(askProblemText(r));
      return;
    }
    chat.reload();
    const keep = (t: ChatTurn) => setMine((xs) => [...xs.filter((x) => x.id !== t.id), t]);
    keep(r.turn);
    // One that ended at once (a lower, a raise) reads the cards now; a running one does when it ends (above).
    if (r.turn.status !== "running") {
      if (r.turn.kind !== "question") settled();
      return;
    }
    // A meeting the owner opened: read it every 3 s until it ends. One that can't be read any more is let go, so the
    // chat box doesn't wait on it forever.
    const done = await waitForTurn(vault, r.turn.id, { ...(signal ? { signal } : {}), onUpdate: keep });
    if (signal?.aborted) return;
    if (!done || done.status === "running") {
      setMine((xs) => xs.filter((x) => x.id !== r.turn.id));
      // The line goes again if the chat shows that turn later (the agent came back and finished it).
      miss(LOST_TEXT, r.turn.id);
    }
  }

  const items = chatRows(turns, missed);

  const rows = (
    <>
      {(items.length > 0 || asking) && <CouncilDivider text="Chat with the council" />}
      {items.map(({ turn, missed: m }) =>
        turn ? (
          <TurnRows
            key={turn.id}
            turn={turn}
            requests={requests}
            goal={{
              now: goalIs,
              base,
              owner: isOwner,
              step: goals.get(turn.id) ?? null,
              busy: goalBusy,
              apply: (p) => void applyGoal(turn.id, p),
            }}
          />
        ) : m ? (
          <div key={`m${m.key}`} className="chat-turn" data-chat="missed">
            <OwnerLine text={m.question} to={null} />
            <AgentMessage agent="kit" mood="alert">
              {m.text}
            </AgentMessage>
          </div>
        ) : null,
      )}
      {asking && (
        <div className="chat-turn" data-chat="asking">
          <OwnerLine text={asking.question} to={null} />
          <Typing agent={asking.to ?? "kit"} />
        </div>
      )}
    </>
  );

  // The owner writes through the site's chat box; anyone else reads the chat and sees who can write.
  const composer = isOwner ? (
    <div className="vault-chat" data-chat="composer">
      <Composer
        label="Talk to the council"
        placeholder={busy ? "The council is answering…" : "Ask the council, or @Lumen / @Nyx for one of them"}
        quick={QUICK_QUESTIONS}
        disabled={busy}
        note={hint ? <span className="chat-hint">{hint}</span> : PUBLIC_NOTE}
        onSend={take}
      />
    </div>
  ) : (
    <div className="composer" data-chat="composer">
      {wallet.address === null ? (
        <div className="composer-note">
          <button type="button" className="btn sm" onClick={wallet.connect}>
            Connect Phantom
          </button>{" "}
          on {shortAddress(owner ?? "")} to talk to the council. {PUBLIC_NOTE}
        </div>
      ) : (
        <div className="composer-note" data-chat="watching">
          You’re watching this vault. Only its owner, {shortAddress(owner ?? "")}, talks to the council; the chat shows
          here for anyone.
        </div>
      )}
    </div>
  );

  return { rows, composer, askTier };
}

type GoalStep = { state: "signing" } | { state: "failed"; text: string };

/** The id of a signature request's card on the vault screen, which a raise asked in the chat links to (DES-1014). */
export function requestAnchor(id: string): string {
  return `request-${id}`;
}

function OwnerLine({ text, to }: { text: string; to: ChatAgent | null }) {
  return (
    <div className="msg-u in">
      {to && <span className="at">@{AGENTS[to].name}</span>}
      {text}
    </div>
  );
}

/** One turn: the owner's line, then the answer, the agent typing while it runs, or the line it failed with. */
function TurnRows({
  turn,
  requests,
  goal,
}: {
  turn: ChatTurn;
  requests: ReadonlyMap<string, RequestState> | null;
  goal: {
    now: GoalChoice | null;
    base: string;
    owner: boolean;
    step: GoalStep | null;
    busy: boolean;
    apply(proposal: GoalChoice): void;
  };
}) {
  const raise = turn.raise;
  const lower = turn.status === "answered" ? turn.lower : undefined;
  const proposal = turn.status === "answered" ? goalChoiceOf(turn.goal?.proposal) : null;
  const from = goalChoiceOf(turn.goal?.current) ?? DEFAULT_GOAL;
  return (
    <div className="chat-turn" data-chat="turn" data-status={turn.status}>
      <OwnerLine text={turn.question} to={turn.to} />
      {turn.status === "running" && turn.kind === "move" ? (
        <>
          <CouncilDivider text="The council is meeting on it" />
          <div className="quiet">A meeting takes a few minutes. Its decision shows here and with the meetings.</div>
        </>
      ) : turn.status === "running" ? (
        <Typing agent={turn.to ?? turn.agent} />
      ) : (
        <AgentMessage
          agent={turn.agent}
          mood={turn.status === "failed" ? "alert" : undefined}
          answering={turn.to !== null && turn.to === turn.agent}
          card={
            proposal ? (
              <GoalCard proposal={proposal} from={from} {...goal} />
            ) : turn.status === "answered" && (turn.cites.length > 0 || raise || lower) ? (
              <div className="chat-cites">
                {lower && (
                  <span data-chat="lower">
                    Tier {lower.from} → Tier {lower.to}
                    {lower.tx && (
                      <>
                        {" · "}
                        <a href={explorerTx(lower.tx, ENDPOINT)} target="_blank" rel="noreferrer">
                          Transaction ↗
                        </a>
                      </>
                    )}
                  </span>
                )}
                {raise &&
                  (requests?.get(raise.signatureId) !== "gone" ? (
                    <a href={`#${requestAnchor(raise.signatureId)}`} data-chat="raise">
                      Sign the raise on its card ↑
                    </a>
                  ) : (
                    <span data-chat="raise-gone">Its signature card is gone: signed, turned down or replaced</span>
                  ))}
                {raise && turn.cites.length > 0 && " · "}
                {turn.cites.length > 0 && `Read: ${turn.cites.join(" · ")}`}
              </div>
            ) : undefined
          }
        >
          {turn.status === "failed" ? <span className="chat-dim">{turn.answer}</span> : turn.answer}
        </AgentMessage>
      )}
    </div>
  );
}

/**
 * A goal the council proposes (DES-1012): each pick now and after Apply, which saves it with one Phantom message
 * signature. What Apply saves is the card's change on top of the goal now (an older card never undoes a later one), and
 * "the vault's goal now" comes only from the vault's goal, read again after a save. A goal only makes the council more
 * careful; what a job may do alone still comes from its tier.
 */
function GoalCard({
  proposal,
  from,
  now,
  base,
  owner,
  step,
  busy,
  apply,
}: {
  proposal: GoalChoice;
  /** The goal the card was proposed from (the turn's `goal.current`). */
  from: GoalChoice;
  /** The vault's goal now; null before the vault is read. */
  now: GoalChoice | null;
  base: string;
  owner: boolean;
  step: GoalStep | null;
  /** A goal card is being applied (Phantom, then the agent): the others wait too. */
  busy: boolean;
  apply(goal: GoalChoice): void;
}) {
  const next = now ? goalToApply(proposal, from, now) : proposal;
  const inUse = now !== null && sameGoal(now, next);
  return (
    <div className="chat-goal" data-chat="goal">
      {goalRows(next, now ?? from, base).map((r) => (
        <div key={r.label} className="kv">
          <span className="k">{r.label}</span>
          <span className="v">
            {r.now !== r.next && <s className="chat-dim">{r.now}</s>} {r.next}
          </span>
        </div>
      ))}
      <div className="chat-goal-act">
        {inUse ? (
          <span data-chat="goal-saved">
            {sameGoal(now, proposal)
              ? "This is the vault’s goal now. The council meets by it."
              : "The vault’s goal already has this, or goes further. The council meets by it."}
          </span>
        ) : !owner ? (
          <span className="chat-dim">Only the vault’s owner applies a goal.</span>
        ) : now === null ? (
          <span className="chat-dim">Reading the vault’s goal…</span>
        ) : (
          <>
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => apply(next)}>
              {step?.state === "signing" ? "Sign in Phantom…" : "Apply goal"}
            </button>
            <span className={step?.state === "failed" && !busy ? "chat-hint" : "chat-dim"}>
              {busy && step?.state !== "signing"
                ? "Another goal card is being applied."
                : step?.state === "failed"
                  ? step.text
                  : "One message signature, no transaction."}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
