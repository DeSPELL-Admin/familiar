"use client";

import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import { askCouncil, type ChatAgent, type ChatTurn, chatTurnOf, lineLength, MAX_LINE } from "../lib/council-chat.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import { askProblemText, chatRefreshMs, mergeTurns, PUBLIC_NOTE, QUICK_QUESTIONS } from "../lib/vault-chat.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { AGENTS } from "./characters.tsx";
import { AgentMessage, CouncilDivider, Typing } from "./chat.tsx";
import { Icon } from "./icons.tsx";

/** A line that did not reach the council: the owner's words and what Kit says about them. Kept on this page only. */
interface Missed {
  key: number;
  at: string;
  question: string;
  to: ChatAgent | null;
  text: string;
}

/** The line being sent: shown with the answering agent typing until the agent answers. */
interface Asking {
  question: string;
  to: ChatAgent | null;
}

/**
 * The vault's chat with the council (DES-1016): the turns so far, read from the agent again at the screen's pace
 * (every 3 s while one runs), and, for the vault's owner, the input that sends a line. The chat is public: anyone who
 * opens the vault reads it, without an input. `rows` go at the end of the vault's thread, `composer` under it.
 */
export function useVaultChat({
  vault,
  owner,
  every,
}: {
  vault: string;
  /** The vault's owner; null until the agent knows the vault (the chat is not read before). */
  owner: string | null;
  every: number;
}): {
  rows: ReactNode;
  composer: ReactNode;
} {
  const wallet = usePhantom();
  const [mine, setMine] = useState<ChatTurn[]>([]);
  const [missed, setMissed] = useState<Missed[]>([]);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [text, setText] = useState("");
  const [pace, setPace] = useState(every);
  const chat = useAgent<unknown[]>(owner ? `/vaults/${encodeURIComponent(vault)}/chat` : null, pace);
  const read = chat.state === "ok" && Array.isArray(chat.data) ? chat.data.flatMap((x) => chatTurnOf(x) ?? []) : [];
  const turns = mergeTurns(read, mine);
  const want = chatRefreshMs(turns, every);
  useEffect(() => setPace(want), [want]);
  const keys = useRef(0);
  // An answer that lands after the owner left the vault is dropped.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // The page follows new lines while the reader is at the bottom, and always after the owner sends one.
  const answered = turns.filter((t) => t.status !== "running").length;
  const { follow } = useFollowBottom(turns.length * 2 + missed.length * 2 + answered + (asking ? 1 : 0));

  const isOwner = wallet.address !== null && wallet.address === owner;
  const busy = asking !== null || turns.some((t) => t.status === "running");

  async function send(line: string, to: ChatAgent | null) {
    const question = line.trim();
    if (!isOwner || !wallet.signMessage || !wallet.address || busy || lineLength(question) < 1) return;
    follow();
    setAsking({ question, to });
    const r = await askCouncil({
      vault,
      owner: wallet.address,
      signMessage: wallet.signMessage,
      body: { text: question, ...(to ? { to } : {}) },
    });
    if (!live.current) return;
    setAsking(null);
    if (r.ok) setMine((xs) => [...xs.filter((x) => x.id !== r.turn.id), r.turn]);
    else {
      const at = new Date().toISOString();
      setMissed((xs) => [...xs, { key: keys.current++, at, question, to, text: askProblemText(r) }]);
    }
    // 409: the turn already running shows from the next read.
    chat.reload();
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || !text.trim()) return;
    const line = text;
    setText("");
    void send(line, null);
  }

  const items = [
    ...turns.map((turn) => ({ at: turn.askedAt, turn, missed: null })),
    ...missed.map((m) => ({ at: m.at, turn: null, missed: m })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const rows = (
    <>
      {(items.length > 0 || asking) && <CouncilDivider text="Chat with the council" />}
      {items.map(({ turn, missed: m }) =>
        turn ? (
          <TurnRows key={turn.id} turn={turn} />
        ) : m ? (
          <div key={`m${m.key}`} className="chat-turn" data-chat="missed">
            <OwnerLine text={m.question} to={m.to} />
            <AgentMessage agent="kit" mood="alert">
              {m.text}
            </AgentMessage>
          </div>
        ) : null,
      )}
      {asking && (
        <div className="chat-turn" data-chat="asking">
          <OwnerLine text={asking.question} to={asking.to} />
          <Typing agent={asking.to ?? "kit"} />
        </div>
      )}
    </>
  );

  const composer = (
    <div className="composer vc vault-chat" data-chat="composer">
      {isOwner ? (
        <>
          <div className="qr">
            {QUICK_QUESTIONS.map((q) => (
              <button key={q} type="button" disabled={busy} onClick={() => void send(q, null)}>
                {q}
              </button>
            ))}
          </div>
          <form onSubmit={onSubmit}>
            <input
              aria-label="Talk to the council"
              placeholder={busy ? "The council is answering…" : "Ask the council about this vault"}
              maxLength={MAX_LINE}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button type="submit" className="send" aria-label="Send" disabled={busy || !text.trim()}>
              <Icon.up />
            </button>
          </form>
          <div className="chat-note">{PUBLIC_NOTE}</div>
        </>
      ) : wallet.address === null ? (
        <div className="chat-note">
          <button type="button" className="btn sm" onClick={wallet.connect}>
            Connect Phantom
          </button>{" "}
          on {shortAddress(owner ?? "")} to talk to the council. {PUBLIC_NOTE}
        </div>
      ) : (
        <div className="chat-note" data-chat="watching">
          You’re watching this vault. Only its owner, {shortAddress(owner ?? "")}, talks to the council; the chat shows
          here for anyone.
        </div>
      )}
    </div>
  );

  return { rows, composer };
}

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
function TurnRows({ turn }: { turn: ChatTurn }) {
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
            turn.status === "answered" && (turn.cites.length > 0 || turn.raise) ? (
              <div className="chat-cites">
                {turn.raise && (
                  <a href={`#${requestAnchor(turn.raise.signatureId)}`} data-chat="raise">
                    Sign the raise on its card ↑
                  </a>
                )}
                {turn.raise && turn.cites.length > 0 && " · "}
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
