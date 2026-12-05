"use client";

import {
  type ChainKey,
  describeGoal,
  type GoalSymbols,
  goalChips,
  goalLoosens,
  type Hex,
  sameGoal,
  type VaultGoal,
} from "@familiar/shared";
import { useState } from "react";
import { applyGoal, type GoalApplied, goalHcsLink, goalRefusalText } from "../lib/goals.ts";
import { clearOwnerSession, ownerSessionHeader } from "../lib/owner-session.ts";
import { WalletStep } from "../lib/owner-wallet.ts";
import type { WalletState } from "../lib/wallet.tsx";
import { AGENTS, Avatar } from "./characters.tsx";
import { Icon } from "./icons.tsx";
import "./goal.css";

export type { GoalApplied } from "../lib/goals.ts";

type Step =
  | { state: "idle" }
  | { state: "signing" }
  | { state: "sending" }
  | { state: "applied"; set: GoalApplied }
  | { state: "dismissed" }
  | { state: "failed"; note: string };

export interface GoalConfirmCardProps {
  chain: ChainKey;
  vault: Hex;
  /** The vault's owner: the session that sets the goal is signed as this address on the vault's chain. */
  owner: Hex;
  wallet: WalletState;
  /** The goal the owner is asked to apply. */
  proposal: VaultGoal;
  /** The vault's goal now, or null without one: the card strikes through what each agent judged by before. */
  previous: VaultGoal | null;
  symbols: GoalSymbols;
  /** "New goal" by default. */
  title?: string;
  /** A goal already applied (Change goal): the card shows it as applied, with its HCS link. */
  applied?: GoalApplied;
  onApplied?: (set: GoalApplied) => void;
  onDismiss?: () => void;
}

/**
 * The goal card (DES-932, design scene 2 and 8): the new goal's chips, what each agent judges by under it (with the rule
 * before struck through) and Apply. Apply sets the goal on the server as the vault's owner: the owner's session (one
 * signature per vault for 24 hours, kept from the chat or the signature card) and no transaction, because a goal only
 * makes the council more careful. A goal that loosens the current one is not offered this round.
 */
export function GoalConfirmCard(props: GoalConfirmCardProps) {
  const {
    chain,
    vault,
    owner,
    wallet,
    proposal,
    previous,
    symbols,
    title,
    applied: done,
    onApplied,
    onDismiss,
  } = props;
  const [step, setStep] = useState<Step>(done ? { state: "applied", set: done } : { state: "idle" });
  const loosens = goalLoosens(previous, proposal).length > 0;
  const same = previous !== null && sameGoal(previous, proposal);
  const busy = step.state === "signing" || step.state === "sending";

  async function apply() {
    setStep({ state: "sending" });
    let session: string;
    try {
      session = await ownerSessionHeader(wallet, chain, vault, owner, () => setStep({ state: "signing" }));
    } catch (e) {
      const why = e instanceof WalletStep ? e.message : "MetaMask did not sign the session.";
      setStep({ state: "failed", note: `Nothing was set. ${why}` });
      return;
    }
    setStep({ state: "sending" });
    const answer = await applyGoal(chain, vault, proposal, session);
    if (!answer.ok) {
      // As the chat does: forget a session the server refused, so the next try signs a new one.
      if (answer.status === 401 || answer.status === 403) clearOwnerSession(chain, vault);
      setStep({ state: "failed", note: goalRefusalText(answer) });
      return;
    }
    setStep({ state: "applied", set: answer.value });
    onApplied?.(answer.value);
  }

  const applied = step.state === "applied" ? step.set : null;
  const hcs = applied ? goalHcsLink(applied.hcs) : null;
  const pill = applied ? (
    <span className="pill mint" style={{ marginLeft: "auto" }}>
      <Icon.check />
      Applied
    </span>
  ) : (
    <span className="pill grey" style={{ marginLeft: "auto" }}>
      {step.state === "dismissed" ? "Not applied" : "Not applied yet"}
    </span>
  );

  return (
    <div className="goal-card" data-card="goal-confirm">
      <div className="goal-hd">
        {title ?? "New goal"}
        {pill}
      </div>
      <GoalRules proposal={proposal} previous={previous} symbols={symbols} />
      <div className="goal-note">
        <Icon.shield />
        <span>Only makes us more careful, so no transaction. Tier limits stay the same.</span>
      </div>
      {loosens && !applied && (
        <div className="goal-note bad" role="status">
          <span>That loosens your goal — not available yet.</span>
        </div>
      )}
      {step.state === "signing" && (
        <div className="goal-note" role="status">
          <span>Sign in with MetaMask first: one signature for this vault, good for 24 hours…</span>
        </div>
      )}
      {step.state === "failed" && (
        <div className="goal-note bad" role="status">
          <span>{step.note}</span>
        </div>
      )}
      {applied ? (
        <div className="goal-links">
          {hcs ? (
            <a className="link" href={hcs.url} target="_blank" rel="noreferrer">
              {hcs.label}
              <Icon.ext />
            </a>
          ) : (
            <span className="dim">
              {applied.unchanged ? "This is your goal already." : "Kept on the server until it restarts."}
            </span>
          )}
        </div>
      ) : (
        step.state !== "dismissed" && (
          <div className="goal-acts">
            <button
              type="button"
              className={`btn primary sm${busy ? " pending" : ""}`}
              disabled={busy || loosens || same}
              onClick={() => void apply()}
            >
              <Icon.check />
              {same ? "Already your goal" : step.state === "sending" ? "Applying…" : "Apply"}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => {
                setStep({ state: "dismissed" });
                onDismiss?.();
              }}
            >
              Not now
            </button>
          </div>
        )
      )}
    </div>
  );
}

/** The goal's chips and what each agent judges by under it, the rule before struck through (scenes 2 and 8). */
export function GoalRules({
  proposal,
  previous,
  symbols,
}: {
  proposal: VaultGoal;
  previous: VaultGoal | null;
  symbols: GoalSymbols;
}) {
  return (
    <>
      <div className="goal-chips">
        {goalChips(proposal, symbols).map((c) => (
          <span key={c} className="goal-chip">
            {c}
          </span>
        ))}
      </div>
      <div>
        {describeGoal(previous, proposal, symbols).map((l) => (
          <div key={l.agent} className="goal-rule">
            <Avatar agent={l.agent} size={32} />
            <div>
              <div className="nm">
                <b style={{ color: AGENTS[l.agent].color }}>{AGENTS[l.agent].name}</b>
                {AGENTS[l.agent].role}
              </div>
              <div className="now">{l.now}</div>
              {l.was && <div className="was">{l.was}</div>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
