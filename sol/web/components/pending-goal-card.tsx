"use client";

import { useEffect, useState } from "react";
import type { VaultView } from "../lib/api-types.ts";
import { type Goal, goalLine } from "../lib/goal.ts";
import { goalSaveLine, saveOwnerGoal } from "../lib/goal-save.ts";
import { pendingGoal, setPendingGoal } from "../lib/pending-goal.ts";
import type { PoolOption } from "../lib/pools.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";

/**
 * The goal picked on /new that the agent doesn't have yet (DES-1000): the owner opened the vault or closed the tab
 * before it was saved. Shown while the agent reports its default −3% and this browser still keeps that goal; saving
 * it is the same one Phantom message as on /new. Once the agent reports the owner's goal, the kept one is dropped.
 */
export function PendingGoalCard({
  vault,
  view,
  pool,
  onSaved,
}: {
  vault: string;
  view: Pick<VaultView, "owner" | "goal">;
  pool: PoolOption;
  onSaved(): void;
}) {
  const wallet = usePhantom();
  const [goal, setGoal] = useState<Goal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = view.goal.source;

  useEffect(() => {
    if (source === "owner") {
      setPendingGoal(vault, null);
      setGoal(null);
    } else setGoal(pendingGoal(vault));
  }, [vault, source]);

  if (!goal || source !== "default") return null;
  const isOwner = wallet.address === view.owner;

  const save = async () => {
    if (!wallet.signMessage || !wallet.address || busy) return;
    setBusy(true);
    setError(null);
    const r = await saveOwnerGoal({ vault, goal, owner: wallet.address, signMessage: wallet.signMessage });
    setBusy(false);
    if (r.ok) {
      setPendingGoal(vault, null);
      setGoal(null);
      onSaved();
    } else setError(goalSaveLine(r, goal).text);
  };

  return (
    <div className="card cardpad" data-card="pending-goal">
      <span>
        The goal you picked, <b>{goalLine(goal, pool)}</b>, isn’t saved with the agents yet, so they use −3%.
      </span>
      {error && (
        <span className="note" style={{ color: "var(--coral)" }}>
          {error}
        </span>
      )}
      <div className="acts">
        {isOwner && wallet.signMessage ? (
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => void save()}>
            {busy ? "Sign the message in Phantom" : "Save goal"}
          </button>
        ) : (
          <span className="note">Connect Phantom on {shortAddress(view.owner)} to save it · one message, no fee</span>
        )}
      </div>
    </div>
  );
}
