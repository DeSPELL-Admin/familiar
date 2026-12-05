"use client";

import type { Hex, TickRange } from "@familiar/shared";
import { useState } from "react";
import { DEPLOYMENTS, rangeAtTicks } from "../lib/onchain.ts";
import { sendOwnerMove } from "../lib/owner-moves.ts";
import { clearOwnerSession, ownerSessionHeader } from "../lib/owner-session.ts";
import { WalletStep } from "../lib/owner-wallet.ts";
import type { SignatureRequest } from "../lib/signatures.ts";
import type { VaultRef } from "../lib/vault-ref.ts";
import { useWallet } from "../lib/wallet.tsx";
import { Icon } from "./icons.tsx";
import { MoveSignCard, priceLabel, signMoveRequest, TxLink } from "./sign-card.tsx";
import "./goal.css";

type Phase =
  | { at: "idle" }
  | { at: "signing-in" }
  | { at: "sending" }
  | { at: "alone"; url: string | null }
  | { at: "failed"; why: string };

/**
 * The goal's widen offer (DES-932, decision 6): from 80% of the loss limit the council holds and the meeting record
 * carries the vault's range ±10% wide on the same center (`record.goal.widen`). Signing it goes through the owner's own
 * range move ("Adjust the range", `POST /moves`): a new width is never the agents' to send alone, so the server answers
 * with a signature request and the signature card (MetaMask's EIP-712 signature, Shrink to fit, Reject) takes it from
 * there. Nothing moves until the owner signs.
 */
export function GoalWidenCard({
  vref,
  from,
  widen,
  request,
  onRequest,
}: {
  vref: VaultRef;
  /** The vault's range when the council held. */
  from: TickRange;
  widen: TickRange;
  /** The request this card handed over, as the screen's list has it now. */
  request: SignatureRequest | undefined;
  onRequest(record: SignatureRequest): void;
}) {
  const wallet = useWallet();
  const owner = vref.stored?.owner as Hex | undefined;
  const [phase, setPhase] = useState<Phase>({ at: "idle" });
  const [handed, setHanded] = useState<SignatureRequest | null>(null);
  const shown = request ?? handed;
  if (shown) return <MoveSignCard request={shown} onUpdate={onRequest} />;

  const d = DEPLOYMENTS[vref.pool.id];
  const label = (t: TickRange) => rangeAtTicks(d, t).map(priceLabel).join(" – ");
  const busy = phase.at === "signing-in" || phase.at === "sending";

  async function sign() {
    if (!owner) return;
    setPhase({ at: "sending" });
    let session: string;
    try {
      session = await ownerSessionHeader(wallet, vref.chain, vref.vault as Hex, owner, () =>
        setPhase({ at: "signing-in" }),
      );
    } catch (e) {
      setPhase({ at: "failed", why: e instanceof WalletStep ? e.message : "MetaMask did not sign the session." });
      return;
    }
    setPhase({ at: "sending" });
    const answer = await sendOwnerMove(vref.chain, vref.vault, widen, session);
    if (!answer.ok) {
      if (answer.status === 401 || answer.status === 403) clearOwnerSession(vref.chain, vref.vault as Hex);
      // No answer is not a refusal: the server may have made the request before the page stopped waiting.
      const maybe =
        answer.status === 0 || answer.status === 502 ? " Look at the signature requests before trying again." : "";
      setPhase({ at: "failed", why: `${answer.error}.${maybe}` });
      return;
    }
    const result = answer.value;
    if (result.via === "alone") {
      setPhase({ at: "alone", url: result.execution.explorerUrl });
      return;
    }
    setHanded(result.request);
    onRequest(result.request);
    await signMoveRequest(wallet, result.request, onRequest);
  }

  return (
    <div className="goal-card" data-card="goal-widen">
      <div className="goal-hd">
        Widen to ±10%, same center
        <span className="pill amber" style={{ marginLeft: "auto" }}>
          <Icon.lock />
          Needs your signature
        </span>
      </div>
      <div className="goal-gl" style={{ fontSize: 13, color: "var(--text)" }}>
        <span className="num">{label(from)}</span>
        <span>→</span>
        <span className="num">{label(widen)}</span>
      </div>
      <div className="goal-note">
        <Icon.shield />
        <span>
          A wider range swaps nothing and keeps earning while the price swings. It changes the width, so only you can
          sign it.
        </span>
      </div>
      {phase.at === "signing-in" && (
        <div className="goal-note" role="status">
          <span>Sign in to this vault in MetaMask: once, good for 24 hours…</span>
        </div>
      )}
      {phase.at === "failed" && (
        <div className="goal-note bad" role="status">
          <span>{phase.why}</span>
        </div>
      )}
      {phase.at === "alone" ? (
        <div className="goal-links">
          <span className="pill mint">
            <Icon.check />
            Sent
          </span>
          {phase.url && <TxLink chain={vref.chain} url={phase.url} />}
        </div>
      ) : (
        <div className="goal-acts">
          <button
            type="button"
            className={`btn primary sm${busy ? " pending" : ""}`}
            disabled={busy || !owner}
            onClick={() => void sign()}
          >
            <Icon.lock />
            {phase.at === "sending" ? "Preparing…" : "Sign the wider range"}
          </button>
        </div>
      )}
    </div>
  );
}
