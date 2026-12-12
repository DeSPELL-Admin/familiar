/**
 * Short words for a tool that could not be read (DES-1073). CoinGecko's own error is a long sentence with a link, and a
 * meeting whose tools failed for the same reason used to repeat it once per tool, in Nyx's line and again in every job's
 * card. A meeting now says each cause once, in a few words; a meeting stored before says it the same way when the page
 * shows it (`shortenMeeting`, sol/web). The API serves the record as stored, since its Memo carries the record's hash.
 * No Node imports: the web bundles this file.
 */
import type { MeetingRecord } from "./types.ts";

/** The meeting's scoring tools, in the order the council reads them. */
export const TOOL_NAMES = [
  "outside_signals",
  "move_economics",
  "rebalance_economics",
  "hedge_paper",
  "lst_economics",
  "stake_pool",
] as const;

/** Past this many characters another tool's error is cut, so one odd message cannot fill the bubble. */
const MAX_CAUSE_CHARS = 160;

/**
 * A few words for an error message: CoinGecko's errors by their status and code (sol/data `CoinGeckoError` messages
 * start "CoinGecko 429 (code 10006): …"), any other message as it is, cut to MAX_CAUSE_CHARS.
 */
export function shortCause(message: string): string {
  const text = message.trim();
  const cg = /^CoinGecko (\d{3})(?: \(code (\d+)\))?:/.exec(text);
  if (cg) {
    const status = Number(cg[1]);
    if (cg[2] === "10006") return "CoinGecko didn't answer (monthly limit)";
    if (status === 429) return "CoinGecko didn't answer (rate limit)";
    if (status >= 500) return "CoinGecko didn't answer (server error)";
    return `CoinGecko didn't answer (HTTP ${status})`;
  }
  return text.length > MAX_CAUSE_CHARS ? `${text.slice(0, MAX_CAUSE_CHARS - 1).trimEnd()}…` : text;
}

/** "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * "Could not read outside_signals, hedge_paper and lst_economics: CoinGecko didn't answer (monthly limit)": the tools
 * that failed for one cause together, each cause once, in the order the tools first failed.
 */
export function unreadReason(unread: readonly { tool: string; message: string }[]): string {
  const byCause = new Map<string, string[]>();
  for (const { tool, message } of unread) {
    const cause = shortCause(message);
    byCause.set(cause, [...(byCause.get(cause) ?? []), tool]);
  }
  const parts = [...byCause].map(([cause, tools]) => `${listed(tools)}: ${cause}`);
  return `Could not read ${parts.join("; ")}`;
}

const TOOL_AT = new RegExp(`; (?=(?:${TOOL_NAMES.join("|")}): )`);
const OLD_UNREAD = new RegExp(
  `^Could not read ((?:${TOOL_NAMES.join("|")}): .*?)(\\. Nothing moves until the tools answer\\.)?$`,
  "s",
);

/**
 * A stored meeting's words in today's short form: "Could not read tool: <message>; tool: <message>" (Nyx's line, and
 * every blocked job's reason) and the reference check's "could not read it (<message>)". Text in any other form, or
 * already short, comes back unchanged.
 */
export function shortenToolText(text: string): string {
  const old = OLD_UNREAD.exec(text);
  if (old) {
    const unread = (old[1] ?? "").split(TOOL_AT).map((part) => {
      const at = part.indexOf(": ");
      return { tool: part.slice(0, at), message: part.slice(at + 2) };
    });
    return `${unreadReason(unread)}${old[2] ?? ""}`;
  }
  const check = /^could not read it \((.*)\)$/s.exec(text);
  if (check) return `could not read it (${shortCause(check[1] ?? "")})`;
  return text;
}

/** The meeting as shown: its tool errors in the short form (`shortenToolText`). The record itself is not changed. */
export function shortenMeeting(m: MeetingRecord): MeetingRecord {
  let changed = false;
  const short = (text: string) => {
    const out = shortenToolText(text);
    if (out !== text) changed = true;
    return out;
  };
  const turns = m.turns.map((t) => ({ ...t, text: short(t.text), template: short(t.template) }));
  const decisions = m.decisions.map((d) =>
    d.outcome.status === "blocked" || d.outcome.status === "failed"
      ? { ...d, outcome: { ...d.outcome, reason: short(d.outcome.reason) } }
      : d,
  );
  const checks = m.checks.map((c) => ({ ...c, detail: short(c.detail) }));
  return changed ? { ...m, turns, decisions, checks } : m;
}
