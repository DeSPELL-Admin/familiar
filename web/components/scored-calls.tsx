"use client";

import type { ChainKey } from "@familiar/shared";
import type { ReactNode } from "react";
import {
  agentCards,
  type BeatHolding,
  beatHolding,
  type ResultTone,
  resultCell,
  type ScoredDecision,
} from "../lib/scorecard.ts";
import { useScorer } from "../lib/use-scorer.ts";
import { timeText } from "./council-cards.tsx";

/**
 * What the council screen's right panel needs from the scorer: each call's score, Kit's newest ERC-8004 entry, and the
 * Track record's moves against holding (null while loading or when the scorer is off).
 */
export interface ScoredCalls {
  byMeeting: Map<string, ScoredDecision>;
  kitEntry: { agentId: string; link: string } | null;
  beat: BeatHolding | null;
  /** The scorer answered that it is off (no key, chain not served) or the server is not running. */
  scorerOff: boolean;
}

export function useScoredCalls(chain: ChainKey, vault: string): ScoredCalls {
  const scorer = useScorer(chain, vault);
  const view = scorer.state === "ready" ? scorer.view : null;
  return {
    byMeeting: new Map((view?.decisions ?? []).map((d) => [d.meetingId, d])),
    kitEntry: agentCards(view).find((c) => c.agent === "kit")?.entry ?? null,
    beat: view ? beatHolding(view) : null,
    scorerOff: scorer.state === "off",
  };
}

/** How many of these calls the scorer has scored against holding. */
export function scoredCount(calls: ScoredCalls, meetingIds: string[]): number {
  return meetingIds.filter((id) => calls.byMeeting.get(id)?.status === "scored").length;
}

/** One row of "Last 5 calls vs. holding": a dot in the result's colour, the call's time, and the result or why there
 * is none. */
export function CallResult({
  calls,
  meetingId,
  held,
  children,
}: {
  calls: ScoredCalls;
  meetingId: string;
  held: boolean;
  children: ReactNode;
}) {
  const [text, tone]: [string, ResultTone] = resultCell(calls.byMeeting.get(meetingId), timeText) ?? [
    held ? "Held · not scored" : "Not scored yet",
    "dim",
  ];
  return (
    <>
      <i className={tone} />
      {children}
      <span className={`num ${tone}`} style={{ marginLeft: "auto" }} data-result={tone}>
        {text}
      </span>
    </>
  );
}
