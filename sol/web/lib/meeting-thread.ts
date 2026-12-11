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
 * The meeting's lines in the order they were said, the decision card last: under Kit's line when Kit spoke last, or
 * after the last line under Kit's name alone (a record kept without Kit's line, or one where Nyx answered Kit last).
 */
export function meetingSteps(turns: readonly AgentTurn[]): MeetingStep[] {
  const last = turns.length - 1;
  const kitLast = last >= 0 && turns[last]?.agent === "kit";
  const steps: MeetingStep[] = turns.map((t, i) => ({
    key: `t${i}`,
    agent: t.agent,
    job: t.job,
    text: t.text,
    card: kitLast && i === last,
  }));
  if (!kitLast) steps.push({ key: "kit-card", agent: "kit", job: null, text: null, card: true });
  return steps;
}

/** The turns of a record read for this meeting, or none (not read yet, or a record of another meeting). */
export function turnsOf(record: MeetingRecord | null, id: string): readonly AgentTurn[] {
  return record && record.id === id && Array.isArray(record.turns) ? record.turns : [];
}

/**
 * What Replay does to get the meeting's lines (DES-1046: one read per press at most). `play`: they are read. `wait`:
 * the screen's own first read is on its way (a folded meeting starts it as Replay opens it), so wait for it. `read`:
 * the screen's last read failed and it keeps that answer until a read works, so read once now and play what comes.
 */
export function replayRead(ready: boolean, state: "loading" | "ok" | "missing" | "offline"): "play" | "wait" | "read" {
  if (ready) return "play";
  return state === "loading" ? "wait" : "read";
}

/** How long a line "types" before it shows (a longer line a little longer), and the pause after it, as on Ethereum. */
export const typingMs = (text: string | null) => Math.min(1500, 520 + (text?.length ?? 0) * 4);
export const STEP_GAP_MS = 260;

export type WakeKind = "price" | "out" | "chat" | "goal" | "plain";

/**
 * Why the meeting woke, as the chip on its title line (as on Ethereum, every meeting has one): a price near or out of
 * the range amber, an outside signal sky, the owner's "Move it now" lilac (its detail is the agent's own sentence about
 * the owner, so the chip says it plainly), a goal check coral with how far behind holding the vault is and how much of
 * the limit that uses, a regular meeting or the vault's first grey with the agent's words.
 */
export function wakeChip(wake: MeetingSummary["wake"]): { kind: WakeKind; text: string } {
  switch (wake.reason) {
    case "near-edge":
    case "out-of-range":
      return { kind: "price", text: `Woke on: ${wake.detail}` };
    case "outside":
      return { kind: "out", text: `Woke on: ${wake.detail}` };
    case "owner":
      return { kind: "chat", text: "You asked in the chat" };
    case "goal": {
      const detail = wake.detail.replace(/^goal:\s*/i, "").trim();
      return { kind: "goal", text: detail ? `Goal check: ${detail}` : "Goal check" };
    }
    default:
      return { kind: "plain", text: wake.detail };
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
