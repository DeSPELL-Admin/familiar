"use client";

import type { AgentName } from "@familiar/shared";
import { type FormEvent, type KeyboardEvent, type ReactNode, useState } from "react";
import { MAX_CHAT_TEXT } from "../lib/council-chat.ts";
import { AGENT_LABEL, mentionQuery, mentionRows } from "../lib/mention.ts";
import { AGENTS, Avatar } from "./characters.tsx";
import { Icon } from "./icons.tsx";
import "./group-chat.css";

/**
 * The council screen's composer with the group chat's "@" (DES-931). The quick replies sit in one row above the line;
 * while the owner types an "@" the row folds and the picker takes its place, so the two never overlap. A pick becomes a
 * chip in front of the line (Backspace on an empty line drops it).
 */
export function GroupComposer({
  text,
  setText,
  to,
  setTo,
  onSubmit,
  quick,
}: {
  text: string;
  setText: (text: string) => void;
  to: AgentName | null;
  setTo: (to: AgentName | null) => void;
  onSubmit: (e: FormEvent) => void;
  /** The quick reply buttons. */
  quick: ReactNode;
}) {
  const query = mentionQuery(text);
  const rows = query === null ? [] : mentionRows(query);
  const picking = query !== null;
  const [active, setActive] = useState(0);
  // "No @" is the picker's last row: it clears the chip, the whole council hears the line and Kit answers.
  const count = rows.length + 1;
  const at = Math.min(active, count - 1);

  function pick(agent: AgentName | null) {
    setTo(agent);
    setText("");
    setActive(0);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (picking) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((at + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(rows[at]?.agent ?? null);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText("");
        return;
      }
    }
    if (e.key === "Backspace" && text === "" && to) setTo(null);
  }

  return (
    <>
      {picking ? (
        <div className="mention" role="listbox" aria-label="Talk to one agent">
          <div className="mention-h">Talk to one agent</div>
          {rows.map((r, i) => (
            <button
              key={r.agent}
              type="button"
              role="option"
              aria-selected={i === at}
              className={i === at ? "mrow on" : "mrow"}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(r.agent)}
            >
              <Avatar agent={r.agent} size={30} />
              <span>
                <span className="mention-n">
                  <b style={{ color: AGENTS[r.agent].color }}>@{r.name}</b> {r.role}
                </span>
                <span className="mention-d">{r.does}</span>
              </span>
              {i === at && <kbd>↵</kbd>}
            </button>
          ))}
          <button
            type="button"
            role="option"
            aria-selected={at === rows.length}
            className={at === rows.length ? "mrow on" : "mrow"}
            onMouseEnter={() => setActive(rows.length)}
            onClick={() => pick(null)}
          >
            <span className="mention-all" aria-hidden>
              <Avatar agent="lumen" size={20} />
              <Avatar agent="nyx" size={20} />
              <Avatar agent="kit" size={20} />
            </span>
            <span>
              <span className="mention-n">
                <b>No @</b>
              </span>
              <span className="mention-d">The whole council hears it, Kit answers</span>
            </span>
            {at === rows.length && <kbd>↵</kbd>}
          </button>
        </div>
      ) : (
        <div className="qr">{quick}</div>
      )}
      <form onSubmit={onSubmit}>
        {to && (
          <button
            type="button"
            className={`mchip ${to}`}
            aria-label={`Talking to ${AGENT_LABEL[to]}. Remove`}
            title="Remove"
            onClick={() => setTo(null)}
          >
            <Avatar agent={to} size={18} />@{AGENT_LABEL[to]}
          </button>
        )}
        <input
          aria-label="Talk to the council"
          placeholder={to ? `Ask ${AGENT_LABEL[to]}…` : "Talk to the council · type @ to ask one agent"}
          maxLength={MAX_CHAT_TEXT}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="send" aria-label="Send" disabled={!text.trim() || picking}>
          <Icon.up />
        </button>
      </form>
    </>
  );
}
