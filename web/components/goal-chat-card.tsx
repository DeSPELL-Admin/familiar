"use client";

import { describeGoal, type GoalSymbols, type VaultGoal } from "@familiar/shared";
import { AgentMessage } from "./chat.tsx";

/**
 * The goal a chat line asked for ("Be careful this week", DES-931): what each agent would judge by, as Kit's card in
 * the thread. Lines come from `describeGoal`, so the chat says what the goal card and the meeting say.
 */
export function GoalChatCard({
  proposal,
  previous,
  symbols,
}: {
  proposal: VaultGoal;
  previous: VaultGoal | null;
  symbols: GoalSymbols;
}) {
  const lines = describeGoal(previous, proposal, symbols);
  return (
    <AgentMessage
      agent="kit"
      card={
        <div className="goalcard">
          {lines.map((l) => (
            <div key={l.agent} className="goalline">
              <b>{l.agent}</b> {l.now}
              {l.was && <s>{l.was}</s>}
            </div>
          ))}
        </div>
      }
    />
  );
}
