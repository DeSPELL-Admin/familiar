/**
 * A council meeting as a chat (DES-1045): what each agent said in the meeting (`MeetingRecord.turns`), in order, with
 * the decision card under Kit's last line, as the demo and the Ethereum vault show a meeting.
 */
import type { AgentTurn, Job, MeetingRecord, MeetingSummary } from "./api-types.ts";

/** One line of the meeting's chat. `card`: the line the decision card hangs under (Kit's last one). */
export interface MeetingStep {
  key: string;
  agent: AgentTurn["agent"];
  job: Job | null;
  /** null: no line was kept for Kit, so the card shows on its own under Kit's name. */
  text: string | null;
  card: boolean;
}

/**
 * The meeting's lines in the order they were said, Kit's last line carrying the decision card. A meeting with no line
 * from Kit (a record kept before Kit spoke, or none read yet) ends with Kit and the card alone.
 */
export function meetingSteps(turns: readonly AgentTurn[]): MeetingStep[] {
  const lastKit = turns.map((t) => t.agent).lastIndexOf("kit");
  const steps: MeetingStep[] = turns.map((t, i) => ({
    key: `t${i}`,
    agent: t.agent,
    job: t.job,
    text: t.text,
    card: i === lastKit,
  }));
  if (lastKit < 0) steps.push({ key: "kit-card", agent: "kit", job: null, text: null, card: true });
  return steps;
}

/** The turns of a record read for this meeting, or none (not read yet, or a record of another meeting). */
export function turnsOf(record: MeetingRecord | null, id: string): readonly AgentTurn[] {
  return record && record.id === id && Array.isArray(record.turns) ? record.turns : [];
}

/** How long a line "types" before it shows (a longer line a little longer), and the pause after it, as on Ethereum. */
export const typingMs = (text: string | null) => Math.min(1500, 520 + (text?.length ?? 0) * 4);
export const STEP_GAP_MS = 260;

/**
 * Why the meeting woke, as the chip on its title line: a price near or out of the range amber, an outside signal sky,
 * the owner's "Move it now" lilac (its detail is the agent's own sentence about the owner, so the chip says it plainly), a
 * goal check coral. A regular meeting (and the vault's first) has no chip: its
 * detail ("Regular meeting, every 60 min") is plain text after the time.
 */
export function wakeChip(
  wake: MeetingSummary["wake"],
): { kind: "price" | "out" | "chat" | "goal"; text: string } | null {
  switch (wake.reason) {
    case "near-edge":
    case "out-of-range":
      return { kind: "price", text: `Woke on: ${wake.detail}` };
    case "outside":
      return { kind: "out", text: `Woke on: ${wake.detail}` };
    case "owner":
      return { kind: "chat", text: "You asked in the chat" };
    case "goal":
      return { kind: "goal", text: "Goal check" };
    default:
      return null;
  }
}

/**
 * Meetings that came after the screen first read the list: those play their lines one by one as they open. `known` is
 * the ids of the first read (null before it); a meeting in the first read is history and shows at once.
 */
export function newMeetingIds(
  known: ReadonlySet<string> | null,
  list: readonly Pick<MeetingSummary, "id">[],
): string[] {
  if (!known) return [];
  return list.filter((m) => !known.has(m.id)).map((m) => m.id);
}
