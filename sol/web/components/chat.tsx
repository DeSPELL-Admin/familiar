"use client";

import { type ReactNode, useCallback, useRef, useState } from "react";
import { AGENTS, type AgentKey, Avatar, type Mood } from "./characters.tsx";

export type ChatItem =
  | {
      kind: "agent";
      agent: AgentKey;
      text?: ReactNode;
      mood?: Mood;
      replyTo?: AgentKey;
      card?: string;
      tag?: ReactNode;
    }
  | { kind: "user"; text: ReactNode }
  | { kind: "divider"; text: string; extra?: ReactNode };

type Shown = ChatItem & { id: number };

export function AgentMessage({
  agent,
  mood,
  replyTo,
  answering,
  tag,
  children,
  card,
}: {
  agent: AgentKey;
  mood?: Mood | undefined;
  replyTo?: AgentKey | undefined;
  /** The owner addressed this agent with "@" (DES-931): its line says it is answering them. */
  answering?: boolean | undefined;
  /** After the name: "Objects" when Nyx stands against the plan. */
  tag?: ReactNode;
  children?: ReactNode;
  card?: ReactNode;
}) {
  const a = AGENTS[agent];
  return (
    <div className={`msg-a in ${agent}`}>
      <Avatar agent={agent} size={36} mood={mood} />
      <div className="body">
        <div className="who">
          <b style={{ color: a.color }}>{a.name}</b>
          {a.role}
          {replyTo && <span className="re">↩ {AGENTS[replyTo].name}</span>}
          {answering && <span className={`ans ${agent}`}>· answering you</span>}
          {tag}
        </div>
        {children && <div className="bub">{children}</div>}
        {card}
      </div>
    </div>
  );
}

/** An agent's "typing" row: its avatar and three blinking dots. */
export function Typing({ agent }: { agent: AgentKey }) {
  const a = AGENTS[agent];
  return (
    <div className={`msg-a in ${agent}`} role="status" aria-label={`${a.name} is typing`}>
      <Avatar agent={agent} size={36} mood="think" />
      <div className="body">
        <div className="who">
          <b style={{ color: a.color }}>{a.name}</b>
          {a.role}
        </div>
        <div className="bub typing">
          <i />
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}

export function CouncilDivider({ text, extra }: { text: string; extra?: ReactNode }) {
  return (
    <div className="council in">
      <span className="stack">
        <Avatar agent="lumen" size={22} />
        <Avatar agent="nyx" size={22} />
        <Avatar agent="kit" size={22} />
      </span>
      <b>{text}</b>
      {extra && <span className="extra">{extra}</span>}
    </div>
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function textLength(node: ReactNode): number {
  if (typeof node === "string") return node.length;
  if (Array.isArray(node)) return node.reduce((n: number, x: ReactNode) => n + textLength(x), 0);
  return 60;
}

/**
 * A thread that plays items one by one with a typing indicator, like the council talking.
 * `speed` > 1 plays faster (used by screenshots and tests through ?fast=1).
 */
export function useThread(speed = 1) {
  const [items, setItems] = useState<Shown[]>([]);
  const [typing, setTyping] = useState<AgentKey | null>(null);
  const nextId = useRef(0);
  /** Bumped by `reset`: a run started before it stops at its next line. */
  const run = useRef(0);

  /** Plays the lines; resolves false when a `reset` cut it short. */
  const say = useCallback(
    async (list: ChatItem[]): Promise<boolean> => {
      const mine = run.current;
      for (const item of list) {
        if (run.current !== mine) return false;
        if (item.kind === "agent") {
          setTyping(item.agent);
          await sleep(Math.min(1500, 520 + textLength(item.text) * 9) / speed);
          if (run.current !== mine) return false;
          setTyping(null);
        }
        setItems((xs) => [...xs, { ...item, id: nextId.current++ }]);
        await sleep((item.kind === "user" ? 450 : 260) / speed);
      }
      return run.current === mine;
    },
    [speed],
  );

  /** Clears the thread and stops whatever is playing (the "Replay" button). */
  const reset = useCallback(() => {
    run.current += 1;
    setTyping(null);
    setItems([]);
  }, []);

  return { items, typing, say, reset };
}

export function Thread({
  items,
  typing,
  renderCard,
}: {
  items: Shown[];
  typing: AgentKey | null;
  renderCard: (key: string) => ReactNode;
}) {
  return (
    <div className="thread">
      {items.map((it) =>
        it.kind === "divider" ? (
          <CouncilDivider key={it.id} text={it.text} extra={it.extra} />
        ) : it.kind === "user" ? (
          <div key={it.id} className="msg-u in">
            {it.text}
          </div>
        ) : (
          <AgentMessage
            key={it.id}
            agent={it.agent}
            mood={it.mood}
            replyTo={it.replyTo}
            tag={it.tag}
            card={it.card ? renderCard(it.card) : undefined}
          >
            {it.text}
          </AgentMessage>
        ),
      )}
      {typing && <Typing agent={typing} />}
    </div>
  );
}
