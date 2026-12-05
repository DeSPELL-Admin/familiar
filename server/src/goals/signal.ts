/**
 * The goal's wake signals (DES-932): the council wakes when the vault's loss against holding reaches 80% of the owner's
 * limit (it holds and offers a wider range) and again when it reaches the limit (every move stops and the owner is
 * asked first), however short the time since its last meeting.
 *
 * These are the signals on now, from the goal book's last measure. The wake check keeps which signals were on, so a
 * signal wakes the council only when it turns on: once on crossing 80%, once on reaching the limit, and again only
 * after the loss has dropped back below. A measure that is missing or old throws instead of answering "none", so the
 * wake check keeps what it had and nothing turns off and on again by itself.
 */
import { formatLoss, type GoalRecord, type GoalStatus } from "@familiar/shared";

export type GoalSignalId = "goal:80" | "goal:limit";

export interface GoalSignal {
  id: GoalSignalId;
  /** The wake chip's text ("Woke on: …"). */
  wakeOn: string;
}

/** The book measures each vault once a minute; a measure older than this is not read as where the vault is now. */
export const GOAL_MEASURE_MAX_AGE_MS = 3 * 60_000;

export function goalSignals(record: GoalRecord | null, status: GoalStatus | null, nowMs: number): GoalSignal[] {
  if (!record) return [];
  if (!status) throw new Error("the vault's goal is not measured yet");
  const age = nowMs - Date.parse(status.at);
  if (!(age <= GOAL_MEASURE_MAX_AGE_MS)) {
    throw new Error(`the vault's goal was last measured ${Math.round(age / 60_000)} min ago`);
  }
  const on: GoalSignal[] = [];
  if (status.state !== "ok") on.push({ id: "goal:80", wakeOn: "loss at 80% of limit" });
  if (status.state === "over") {
    on.push({ id: "goal:limit", wakeOn: `loss at the ${formatLoss(record.goal.lossLimit)} limit` });
  }
  return on;
}
