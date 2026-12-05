import type { AgentName } from "@familiar/shared";
import { splitMention } from "./mention.ts";

/**
 * Who a line in the group chat is for (DES-931): a name typed at its start ("@Lumen what…") wins over the chip, since
 * the owner wrote it last; otherwise the chip's agent, or nobody (the whole council hears it and Kit answers).
 */
export function addressOf(line: string, chip: AgentName | null): { to: AgentName | null; text: string } {
  const typed = splitMention(line);
  return { to: typed.to ?? chip, text: typed.text };
}

/** A goal card in the thread: waiting for Apply, applied, or replaced by a newer card before it was applied. */
export type GoalCardStatus = "waiting" | "applied" | "replaced";

/**
 * A new goal card retires the ones still waiting: each card carries the goal it was proposed against, so applying an
 * older one after a newer one would set a goal built on a stale "before". An applied card stays as it is.
 */
export function withGoalCard<T extends { kind: string }>(
  items: readonly T[],
  card: T & { kind: "goal"; status: GoalCardStatus },
): T[] {
  return [
    ...items.map((x) =>
      x.kind === "goal" && (x as T & { status: GoalCardStatus }).status === "waiting"
        ? { ...x, status: "replaced" as const }
        : x,
    ),
    card,
  ];
}
