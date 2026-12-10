"use client";

import { type FormEvent, type ReactNode, useState } from "react";
import { Icon } from "./icons.tsx";

/**
 * The chat box under a thread: a line and a send button, with quick replies above it when there are any. `onSend` gets
 * the trimmed line and the box clears, unless it answers false (not taken now, e.g. while the council is still
 * talking): then the line stays. `note` is a small line under the box (e.g. who can read the chat).
 */
export function Composer({
  onSend,
  placeholder = "Ask the council anything",
  label = "Message the council",
  quick = [],
  disabled = false,
  note,
}: {
  onSend(line: string): boolean | undefined;
  placeholder?: string;
  label?: string;
  quick?: readonly string[];
  disabled?: boolean;
  note?: ReactNode;
}) {
  const [text, setText] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const line = text.trim();
    if (!line || disabled) return;
    if (onSend(line) !== false) setText("");
  };
  return (
    <div className="composer">
      {quick.length > 0 && (
        <div className="qr">
          {quick.map((q) => (
            <button key={q} type="button" disabled={disabled} onClick={() => onSend(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={submit}>
        <input aria-label={label} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="send" aria-label="Send" disabled={disabled || !text.trim()}>
          <Icon.up />
        </button>
      </form>
      {note && <div className="composer-note">{note}</div>}
    </div>
  );
}
