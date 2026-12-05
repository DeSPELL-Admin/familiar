/**
 * The group chat's "@" (DES-931): the owner can address one agent. The composer shows a picker while the line is an
 * "@" being typed and keeps the pick as a chip; a line typed as "@Nyx why…" without the picker means the same.
 * Only a question is answered by the named agent; the server keeps any other line Kit's.
 */
import { AGENT_NAMES, type AgentName } from "@familiar/shared";

/** The picker's rows: the agent, its role and what it does, as the design's "Talk to one agent" list. */
export const MENTION_ROWS: readonly { agent: AgentName; name: string; role: string; does: string }[] = [
  { agent: "lumen", name: "Lumen", role: "Analyst", does: "Reads the pool and the market" },
  { agent: "nyx", name: "Nyx", role: "Risk", does: "Checks limits and objects" },
  { agent: "kit", name: "Kit", role: "Lead", does: "Decides and answers you" },
];

export const AGENT_LABEL: Record<AgentName, string> = { lumen: "Lumen", nyx: "Nyx", kit: "Kit" };

/**
 * The "@" being typed at the start of the line ("@", "@n", "@Ny"), as the picker's filter, or null when the line is not
 * one: no "@" first, or a space already typed after the name.
 */
export function mentionQuery(text: string): string | null {
  const m = /^@([a-zA-Z]*)$/.exec(text.trimStart());
  return m ? (m[1] ?? "").toLowerCase() : null;
}

/** The picker rows whose name starts with the typed filter. */
export function mentionRows(query: string): typeof MENTION_ROWS {
  return MENTION_ROWS.filter((r) => r.agent.startsWith(query));
}

/**
 * A line that names an agent at its start ("@Nyx why did you oppose?", any case, a comma or colon after the name
 * allowed): the agent and the rest of the line. A line that does not, or names no known agent, is all text.
 */
export function splitMention(line: string): { to: AgentName | null; text: string } {
  const m = /^\s*@([a-zA-Z]+)[\s,:]+(.*)$/s.exec(line);
  const name = m?.[1]?.toLowerCase();
  if (!m || !name || !(AGENT_NAMES as readonly string[]).includes(name)) return { to: null, text: line.trim() };
  return { to: name as AgentName, text: (m[2] ?? "").trim() };
}
