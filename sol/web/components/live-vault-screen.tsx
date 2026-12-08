"use client";

import { useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import type { Job, MeetingSummary, SignalsView, SignatureRequest, Tier, VaultView } from "../lib/api-types.ts";
import { DEMO_STAMP } from "../lib/demo.ts";
import { explorerTx } from "../lib/devnet-vault-client.ts";
import { usd } from "../lib/format.ts";
import { POOLS, type PoolOption, poolById, withPrice } from "../lib/pools.ts";
import { rejectRequest, signRequest } from "../lib/sign-request.ts";
import { NO_EXTRAS } from "../lib/vault-demo.ts";
import { ENDPOINT, shortAddress, usePhantom } from "../lib/wallet.tsx";
import { Side } from "./side.tsx";
import { SourceTag } from "./sources.tsx";
import { ExplorerLink, Links, MemoLink } from "./vault-cards.tsx";
import { VaultPanel } from "./vault-panel.tsx";
import { VaultTop } from "./vault-top.tsx";

/**
 * A real vault's screen, read from the agent API through this site's proxy: the vault view, its signals, the
 * signature requests waiting for the owner (signed as real devnet transactions), and the meetings so far. Nothing
 * here is demo data: while the agent can't be reached or doesn't follow the vault yet, the screen says so.
 */

const JOB_LABEL: Record<Job, string> = { lp: "LP", rebalance: "Rebalance", hedge: "Hedge", lst: "LST" };

const tiersOf = (v: VaultView): Record<Job, Tier> => ({
  lp: v.tiers.lp.tier,
  rebalance: v.tiers.rebalance.tier,
  hedge: v.tiers.hedge.tier,
  lst: v.tiers.lst.tier,
});

/** The pool option for the vault's Whirlpool, priced at the vault's own pool price. */
function poolFor(view: VaultView): PoolOption {
  const base = POOLS.find((p) => p.devnetPool === view.pool) ?? poolById("sol-usdc");
  const priced = withPrice(base, view.price);
  return view.reference.provider === "demo" ? { ...priced, priceStamp: DEMO_STAMP } : priced;
}

export function LiveVaultScreen({ id }: { id: string }) {
  const base = `/vaults/${encodeURIComponent(id)}`;
  const view = useAgent<VaultView>(base);
  const signals = useAgent<SignalsView>(`${base}/signals`);
  const requests = useAgent<SignatureRequest[]>(`${base}/signatures`);
  const meetings = useAgent<MeetingSummary[]>(`${base}/meetings`);
  const [panelOpen, setPanelOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (view.state !== "ok") {
    return (
      <div className="app">
        <Side active={id} />
        <main className="main">
          <div className="thread">
            <div className="card cardpad" data-card="vault-state">
              <b>{shortAddress(id)}</b>
              <span>
                {view.state === "loading"
                  ? "Reading this vault from the agent…"
                  : view.state === "missing"
                    ? "The agent doesn’t follow this vault yet. Its council starts once the agent indexes vaults from the program."
                    : "The agent can’t be reached right now, so there is nothing to show. Try again in a moment."}
              </span>
              <Links>
                <ExplorerLink
                  url={`https://explorer.solana.com/address/${id}?cluster=devnet`}
                  label="Vault account on Solana Explorer"
                />
              </Links>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const v = view.data;
  const pool = poolFor(v);
  const pending = requests.state === "ok" ? requests.data.filter((r) => r.status === "pending") : [];

  return (
    <div className="app">
      <Side active={id} />
      <main className="main">
        <VaultTop view={v} pool={pool} onOpenPanel={() => setPanelOpen(true)} recordHref={`${base}/record`} />
        <div className="thread">
          {note && (
            <div className="card cardpad" role="status">
              <span>{note}</span>
            </div>
          )}
          {pending.map((r) => (
            <RequestCard
              key={r.id}
              request={r}
              onDone={(text) => {
                setNote(text);
                requests.reload();
                view.reload();
              }}
            />
          ))}
          {meetings.state === "ok" && meetings.data.length > 0 ? (
            meetings.data.map((m) => <MeetingRow key={m.id} meeting={m} />)
          ) : (
            <div className="card cardpad" data-card="no-meetings">
              <span className="note">
                {meetings.state === "ok"
                  ? "No council meetings yet. The first one runs when the agent next checks this vault."
                  : meetings.state === "loading"
                    ? "Reading meetings…"
                    : "Meetings can’t be read right now."}
              </span>
            </div>
          )}
        </div>
      </main>
      <VaultPanel
        view={v}
        pool={pool}
        extras={NO_EXTRAS}
        signals={signals.state === "ok" ? signals.data : null}
        tiers={tiersOf(v)}
        paused={v.paused}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        onChangeTier={() => setNote("Changing a tier from this screen comes with the next change (update_limits).")}
        onPause={() => setNote("Pausing the council from this screen comes with the next change.")}
        onFunds={() => setNote("Adding, removing and collecting from this screen come with the next change.")}
      />
    </div>
  );
}

function MeetingRow({ meeting }: { meeting: MeetingSummary }) {
  return (
    <div className="card cardpad" data-card="meeting">
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <b>Council #{meeting.number}</b>
        <span className="note">
          {meeting.wake.detail} ·{" "}
          {new Date(meeting.endedAt).toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {meeting.lines.map((l) => (
          <span key={l.job}>
            {JOB_LABEL[l.job]} · {l.choice.replace(/_/g, " ")} · <b>{l.status.replace(/-/g, " ")}</b>
          </span>
        ))}
      </div>
      {meeting.memo && (
        <Links>
          <MemoLink memo={meeting.memo} />
        </Links>
      )}
    </div>
  );
}

function RequestCard({ request, onDone }: { request: SignatureRequest; onDone(text: string): void }) {
  const wallet = usePhantom();
  const [busy, setBusy] = useState<"sign" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const owner = wallet.publicKey;
  const canSign = Boolean(owner && wallet.signTransaction && wallet.signMessage && request.transaction);
  const canReject = Boolean(owner && wallet.signMessage);

  const sign = async () => {
    if (!owner || !wallet.signTransaction || !wallet.signMessage) return;
    setBusy("sign");
    setError(null);
    try {
      const out = await signRequest(request.id, {
        connection: wallet.connection,
        owner,
        signTransaction: wallet.signTransaction,
        signMessage: wallet.signMessage,
      });
      if (out.status === "signed") onDone(`Signed and sent on devnet: ${explorerTx(out.signature, ENDPOINT)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    if (!owner || !wallet.signMessage) return;
    setBusy("reject");
    setError(null);
    try {
      await rejectRequest(request.id, owner, wallet.signMessage);
      onDone("Turned down. Nothing was sent on chain.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card cardpad" data-card="request">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <b>{JOB_LABEL[request.job]} · needs your signature</b>
        <SourceTag source="devnet" />
      </div>
      <span style={{ color: "var(--coral)" }}>
        {request.reason}
        {request.detail ? ` · ${request.detail}` : ""}
      </span>
      <span className="note">
        Size {usd(request.sizeUsd, 0)} · the tier allows {usd(request.limitUsd, 0)} alone
      </span>
      {!request.transaction && (
        <span className="note">The agent hasn’t built this transaction yet, so it can’t be signed here.</span>
      )}
      {!owner && <span className="note">Connect the owner’s Phantom wallet to answer.</span>}
      {error && (
        <span role="alert" style={{ color: "var(--coral)" }}>
          {error}
        </span>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          className="btn primary sm"
          disabled={!canSign || busy !== null}
          onClick={() => void sign()}
        >
          {busy === "sign" ? "Waiting for Phantom…" : "Sign in Phantom"}
        </button>
        <button type="button" className="btn sm" disabled={!canReject || busy !== null} onClick={() => void reject()}>
          {busy === "reject" ? "Waiting for Phantom…" : "Reject"}
        </button>
      </div>
    </div>
  );
}
