"use client";

import { PublicKey } from "@solana/web3.js";
import { useEffect, useRef, useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import { SOON_MS, vaultRefreshMs } from "../lib/agent-refresh.ts";
import type {
  Job,
  MarketReplayStamp,
  MeetingRecord,
  MeetingSummary,
  SignalsView,
  SignatureRequest,
  Tier,
  VaultView,
} from "../lib/api-types.ts";
import { DEMO_STAMP } from "../lib/demo.ts";
import { explorerTx, sendVaultTransaction } from "../lib/devnet-vault-client.ts";
import { fineUsd } from "../lib/format.ts";
import { requestLimitNote, requestReasonText, wakeLabel } from "../lib/goal.ts";
import { FORCED_TEXT } from "../lib/ledger.ts";
import { type PoolOption, poolForVault, withPrice } from "../lib/pools.ts";
import { choiceWords } from "../lib/position.ts";
import {
  type AnswerNote,
  approvePaper,
  rejectRequest,
  requestText,
  signedNote,
  signRequest,
  when,
} from "../lib/sign-request.ts";
import { requestStates, vaultGoalOf } from "../lib/vault-chat.ts";
import { NO_EXTRAS } from "../lib/vault-demo.ts";
import {
  LOCAL_PAUSE_MS,
  type LocalPause,
  landedAfterAll,
  PAUSED_LINE,
  type PauseNote,
  pausedOnChain,
  pauseLine,
  pauseNoteFits,
  setPausedInstruction,
  shownPaused,
} from "../lib/vault-pause.ts";
import { ENDPOINT, shortAddress, usePhantom } from "../lib/wallet.tsx";
import { PendingGoalCard } from "./pending-goal-card.tsx";
import { Side } from "./side.tsx";
import { SourceTag } from "./sources.tsx";
import { ExplorerLink, Links, MemoLink, OutsideCard } from "./vault-cards.tsx";
import { requestAnchor, useVaultChat } from "./vault-chat.tsx";
import { type FundsMode, VaultFundsSheet } from "./vault-funds-sheet.tsx";
import { TierSheet, VaultPanel } from "./vault-panel.tsx";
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
  const priced = withPrice(poolForVault(view), view.price);
  return view.reference.provider === "demo" ? { ...priced, priceStamp: DEMO_STAMP } : priced;
}

export function LiveVaultScreen({ id }: { id: string }) {
  const base = `/vaults/${encodeURIComponent(id)}`;
  // Read again on a timer (DES-1009): a vault opened right after it is made gets its first meeting a little later.
  const [every, setEvery] = useState(SOON_MS);
  const view = useAgent<VaultView>(base, every);
  // The rest wait until the agent knows the vault: nothing shows them before.
  const known = view.state === "ok";
  const signals = useAgent<SignalsView>(known ? `${base}/signals` : null, every);
  const requests = useAgent<SignatureRequest[]>(known ? `${base}/signatures` : null, every);
  const meetings = useAgent<MeetingSummary[]>(known ? `${base}/meetings` : null, every);
  // A card the owner is signing stays up until Phantom answers, even if a read again no longer lists it as pending, and
  // after that while it shows why the signature didn't go through.
  const [signing, setSigning] = useState<ReadonlySet<string>>(new Set());
  const seen = useRef(new Map<string, SignatureRequest>());
  const want = vaultRefreshMs(view, meetings);
  useEffect(() => setEvery(want), [want]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [note, setNote] = useState<AnswerNote | null>(null);
  // The tier sheet (DES-1012): the job and tier picked; Apply sends it as the owner's chat line.
  const [sheet, setSheet] = useState<{ job: Job; pick: Tier; problem?: string } | null>(null);
  const chat = useVaultChat({
    vault: id,
    owner: known ? view.data.owner : null,
    every,
    requests: requests.state === "ok" ? requestStates(requests.data, signing) : null,
    recheck: requests.reload,
    settled: () => {
      requests.reload();
      meetings.reload();
      view.reload();
    },
    goalNow: known ? vaultGoalOf(view.data.goal) : null,
    base: known ? poolFor(view.data).token0 : "SOL",
  });
  const [funds, setFunds] = useState<FundsMode | null>(null);
  // Pause council (DES-1027): the owner signs set_paused. The line it says, and the state that landed, held until the
  // agent's read of the vault agrees or a minute passes.
  const wallet = usePhantom();
  const [pauseNote, setPauseNote] = useState<(PauseNote & { detail?: string }) | null>(null);
  const [pausing, setPausing] = useState(false);
  const [localPause, setLocalPause] = useState<LocalPause | null>(null);
  const agentPaused = known ? view.data.paused : null;
  useEffect(() => {
    if (!localPause) return;
    if (agentPaused === localPause.paused) return setLocalPause(null);
    const t = setTimeout(() => setLocalPause(null), Math.max(0, LOCAL_PAUSE_MS - (Date.now() - localPause.at)));
    return () => clearTimeout(t);
  }, [agentPaused, localPause]);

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
                    ? "The agent doesn’t follow this vault yet. Its council starts once the agent indexes vaults from the program; this page updates on its own."
                    : "The agent can’t be reached right now, so there is nothing to show. This page tries again on its own."}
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
  const fresh = requests.state === "ok" ? requests.data.filter((r) => r.status === "pending") : [];
  for (const r of fresh) seen.current.set(r.id, r);
  const held = [...signing].flatMap((rid) => {
    const r = seen.current.get(rid);
    return r && !fresh.some((f) => f.id === rid) ? [r] : [];
  });
  const pending = [...fresh, ...held];
  const paused = shownPaused(v.paused, localPause, Date.now());
  const note1 = pauseNote && pauseNoteFits(pauseNote, paused) ? pauseNote : null;
  const pauseText = note1 && pauseLine(note1.next, note1.step, note1.detail);
  // A landed pause's transaction goes on the Paused card; every other line shows on its own.
  const pauseTx = note1?.step === "done" ? note1.tx : undefined;

  const togglePause = async () => {
    if (pausing) return;
    const next = !paused;
    const owner = wallet.publicKey;
    const sendTransaction = wallet.sendTransaction;
    if (!owner || !sendTransaction) return setPauseNote({ next, step: "no-wallet" });
    if (owner.toBase58() !== v.owner) return setPauseNote({ next, step: "not-owner" });
    setPausing(true);
    setPauseNote({ next, step: "signing" });
    const vault = new PublicKey(v.id);
    const landed = (tx?: string) => {
      setLocalPause({ paused: next, at: Date.now() });
      setPauseNote({ next, step: "done", ...(tx ? { tx } : {}) });
      view.reload();
    };
    try {
      const tx = await sendVaultTransaction({ connection: wallet.connection, owner, sendTransaction }, [
        setPausedInstruction(owner, vault, next),
      ]);
      if (tx === "rejected") return setPauseNote(null);
      landed(tx);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // Sent, but its confirmation failed: it may have landed, so the vault account says which (DES-1027 review).
      if ((error as { landedUnknown?: boolean } | null)?.landedUnknown === true) {
        setPauseNote({ next, step: "checking" });
        if (await landedAfterAll(() => pausedOnChain(wallet.connection, vault), next)) return landed();
        view.reload();
      }
      setPauseNote({ next, step: "failed", detail });
    } finally {
      setPausing(false);
    }
  };

  return (
    <div className="app">
      <Side active={id} latest={v} />
      <main className="main">
        <VaultTop view={v} pool={pool} onOpenPanel={() => setPanelOpen(true)} recordHref={`${base}/record`} />
        <div className="thread">
          {note && (
            <div className="card cardpad" role="status" data-card="answer-note">
              <span>{note.text}</span>
              {note.link && (
                <Links>
                  <ExplorerLink url={note.link.url} label={note.link.label} />
                </Links>
              )}
            </div>
          )}
          {/* A landed pause shows on the Paused card below; every other line shows here. */}
          {pauseText && !(note1?.step === "done" && paused) && (
            <div className="card cardpad" role="status" data-card="pause-note">
              <span>{pauseText}</span>
              {pauseTx && (
                <Links>
                  <ExplorerLink url={explorerTx(pauseTx, ENDPOINT)} label="set_paused on Solana Explorer" />
                </Links>
              )}
            </div>
          )}
          {paused && (
            <div className="card cardpad" data-card="paused">
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <span className="pill amber">Paused</span>
                <span>{PAUSED_LINE}</span>
              </div>
              {pauseTx && (
                <Links>
                  <ExplorerLink url={explorerTx(pauseTx, ENDPOINT)} label="set_paused on Solana Explorer" />
                </Links>
              )}
              <div>
                <button type="button" className="btn sm primary" disabled={pausing} onClick={() => void togglePause()}>
                  Resume council
                </button>
              </div>
            </div>
          )}
          <PendingGoalCard vault={id} view={v} pool={pool} onSaved={() => view.reload()} />
          {pending.map((r) => (
            <RequestCard
              key={r.id}
              request={r}
              gone={!fresh.some((f) => f.id === r.id)}
              onBusy={(busy) =>
                setSigning((s) => {
                  if (s.has(r.id) === busy) return s;
                  const next = new Set(s);
                  if (busy) next.add(r.id);
                  else next.delete(r.id);
                  return next;
                })
              }
              onDone={(done) => {
                setNote(done);
                requests.reload();
                view.reload();
              }}
              onFailed={requests.reload}
            />
          ))}
          {signals.state === "ok" && <OutsideCard signals={signals.data} view={v} pool={pool} extras={NO_EXTRAS} />}
          {meetings.state === "ok" && meetings.data.length > 0 ? (
            meetings.data.map((m, i) => (
              <MeetingRow
                key={m.id}
                base={base}
                meeting={m}
                latest={i === 0}
                requests={requests.state === "ok" ? requests.data : []}
              />
            ))
          ) : (
            <div className="card cardpad" data-card="no-meetings">
              <span className="note">
                {meetings.state === "ok"
                  ? "No council meetings yet. The first one runs when the agent next checks this vault, and shows here on its own."
                  : meetings.state === "loading"
                    ? "Reading meetings…"
                    : "Meetings can’t be read right now."}
              </span>
            </div>
          )}
          {chat.rows}
        </div>
        {chat.composer}
      </main>
      <VaultPanel
        view={v}
        pool={pool}
        extras={NO_EXTRAS}
        signals={signals.state === "ok" ? signals.data : null}
        tiers={tiersOf(v)}
        paused={paused}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        onChangeTier={() => {
          setPanelOpen(false);
          setSheet({ job: "lp", pick: v.tiers.lp.tier });
        }}
        onPause={() => void togglePause()}
        onFunds={setFunds}
      />
      {funds && (
        <VaultFundsSheet
          mode={funds}
          view={v}
          pool={pool}
          onClose={() => setFunds(null)}
          onDone={() => view.reload()}
        />
      )}
      {sheet && (
        <TierSheet
          view={v}
          pool={pool}
          tiers={tiersOf(v)}
          job={sheet.job}
          pick={sheet.pick}
          onJob={(j) => setSheet({ job: j, pick: v.tiers[j].tier })}
          onPick={(t) => setSheet((s) => (s ? { job: s.job, pick: t } : s))}
          onClose={() => setSheet(null)}
          raiseLabel="Ask to raise"
          problem={sheet.problem ?? null}
          onApply={() => {
            // A lower goes from the agent at once; a raise comes back as a signature card. Both show in the chat.
            // A line that can't go keeps the sheet open with the reason.
            const why = chat.askTier(sheet.job, v.tiers[sheet.job].tier, sheet.pick);
            setSheet(why ? { ...sheet, problem: why } : null);
          }}
        />
      )}
    </div>
  );
}

/** Outcomes whose reason the owner needs to see on any meeting (a check stopped the job, or a send failed). */
const EXPLAINED = new Set(["blocked", "failed"]);
/** On the newest meeting, why each job held too: "why didn't it move?" is the first question there. */
const EXPLAINED_LATEST = new Set(["blocked", "failed", "held"]);

/** The reason behind each job's outcome, from the meeting's full record. */
export function outcomeReasons(record: MeetingRecord | null): Partial<Record<Job, string>> {
  const out: Partial<Record<Job, string>> = {};
  for (const d of record?.decisions ?? []) {
    const o = d.outcome;
    if ((o.status === "blocked" || o.status === "failed" || o.status === "held") && o.reason) out[d.job] = o.reason;
  }
  return out;
}

function MeetingRow({
  base,
  meeting,
  latest,
  requests,
}: {
  base: string;
  meeting: MeetingSummary;
  latest: boolean;
  requests: SignatureRequest[];
}) {
  // The summary carries each line's status only: the reasons come from the full meeting, read only when shown.
  const shown = latest ? EXPLAINED_LATEST : EXPLAINED;
  const explain = meeting.lines.some((l) => shown.has(l.status));
  const record = useAgent<MeetingRecord>(explain ? `${base}/meetings/${encodeURIComponent(meeting.id)}` : null);
  // The summaries are read again on a timer: when a line's status changes, read its reasons again too.
  const statuses = meeting.lines.map((l) => l.status).join(",");
  const reload = record.reload;
  const firstStatuses = useRef(statuses);
  useEffect(() => {
    if (statuses !== firstStatuses.current) reload();
  }, [statuses, reload]);
  const reasons = outcomeReasons(record.state === "ok" ? record.data : null);
  return (
    <div className="card cardpad" data-card="meeting">
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <b>Council #{meeting.number}</b>
        {wakeLabel(meeting.wake) && (
          <span className="pill amber" data-wake={meeting.wake.reason}>
            {wakeLabel(meeting.wake)}
          </span>
        )}
        <span className="note">
          {meeting.wake.detail} · {when(meeting.endedAt)}
        </span>
        {meeting.marketReplay && <ReplayPill />}
      </div>
      {meeting.marketReplay && <ReplayNote replay={meeting.marketReplay} />}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {meeting.lines.map((l) => (
          <span key={l.job}>
            {JOB_LABEL[l.job]} · {choiceWords(l.choice)} · <b>{l.status.replace(/-/g, " ")}</b>
            {l.status === "needs-signature" &&
              (() => {
                const r = requests.find((q) => q.meeting === meeting.id && q.job === l.job);
                const text = requestText(r);
                return text ? (
                  <span className="note" data-request={r?.status}>
                    {" "}
                    · {text}
                    {r?.signature && (
                      <>
                        {" "}
                        <a href={explorerTx(r.signature, ENDPOINT)} target="_blank" rel="noreferrer">
                          tx ↗
                        </a>
                      </>
                    )}
                  </span>
                ) : null;
              })()}
            {l.status === "executed" && l.explorer && (
              <span className="note">
                {" "}
                ·{" "}
                <a href={l.explorer} target="_blank" rel="noreferrer" data-tx={l.job}>
                  tx ↗
                </a>
              </span>
            )}
            {l.forced && <ForcedPill />}
            {shown.has(l.status) && reasons[l.job] && (
              <span className="note" data-reason={l.job}>
                {" "}
                · {reasons[l.job]}
              </span>
            )}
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

/** A meeting whose scoring read a replayed mainnet hour (`SOL_AGENT_REPLAY_VAULTS`, DES-1042). */
function ReplayPill() {
  return (
    <span className="pill lilac" data-replay="true">
      Mainnet replay
    </span>
  );
}

/** What was replayed and what stayed live, in one line under the meeting's title. */
export function replayText(replay: MarketReplayStamp): string {
  const hour = `${replay.at.slice(0, 10)} ${replay.at.slice(11, 16)} UTC`;
  return `Market inputs: ${replay.pool} at ${hour} (replay hour ${replay.hour}${replay.ended ? ", the window's last" : ""}), scaled to the devnet pool's price. The vault, its tokens and every transaction are live devnet.`;
}

function ReplayNote({ replay }: { replay: MarketReplayStamp }) {
  return (
    <span className="note" data-replay-note="true">
      {replayText(replay)}
    </span>
  );
}

/** A rehearsal's forced choice, not the formula's (`SOL_AGENT_FORCE_ACTION`). */
function ForcedPill() {
  return (
    <span className="pill lilac" data-forced="true" style={{ marginLeft: 6 }}>
      {FORCED_TEXT}
    </span>
  );
}

/** Seconds left until `at`, ticking each second while `at` is set; null without one. */
function useSecondsLeft(at: string | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!at) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [at]);
  if (!at) return null;
  const ms = Date.parse(at) - now;
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : null;
}

/**
 * A paper hedge request has no transaction: the owner approves it with a wallet message, nothing goes on chain. The
 * owner's tier raise is a real set_tier on any job, the hedge's too (DES-1014).
 */
const isPaper = (r: SignatureRequest) =>
  r.choice.kind !== "set_tier" && (r.job === "hedge" || r.choice.kind === "hold" || r.choice.kind === "hedge_resize");

function RequestCard({
  request,
  gone,
  onBusy,
  onDone,
  onFailed,
}: {
  request: SignatureRequest;
  /** The last read no longer lists the request as pending: the card stays only while it is busy or shows an error. */
  gone: boolean;
  /** True while the card must stay up: Phantom is open, or the card shows why it didn't go through. */
  onBusy(busy: boolean): void;
  onDone(note: AnswerNote): void;
  /** The answer didn't go through: the requests are read again (the agent may have answered or replaced this one). */
  onFailed(): void;
}) {
  const wallet = usePhantom();
  const [busy, setBusy] = useState<"sign" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const holding = busy !== null || error !== null;
  const tell = useRef(onBusy);
  tell.current = onBusy;
  useEffect(() => {
    tell.current(holding);
  }, [holding]);
  useEffect(() => () => tell.current(false), []);
  // The rebuilt transaction's expiry while Phantom is open.
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const left = useSecondsLeft(busy === "sign" ? expiresAt : null);
  const owner = wallet.publicKey;
  const paper = isPaper(request);
  const canSign = Boolean(owner && wallet.signMessage && (paper || wallet.signTransaction));
  const canReject = Boolean(owner && wallet.signMessage);

  const sign = async () => {
    if (!owner || !wallet.signMessage) return;
    setBusy("sign");
    setError(null);
    setExpiresAt(null);
    try {
      if (paper) {
        await approvePaper(request.id, owner, wallet.signMessage);
        onDone({ text: "Approved. The paper hedge is recorded; nothing was sent on chain." });
        return;
      }
      if (!wallet.signTransaction) return;
      const out = await signRequest(request.id, {
        connection: wallet.connection,
        owner,
        signTransaction: wallet.signTransaction,
        signMessage: wallet.signMessage,
        onFresh: (r) => setExpiresAt(r.transactionExpiresAt ?? null),
      });
      if (out.status === "signed") onDone(signedNote(out.signature, ENDPOINT));
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      // A raise the agent no longer offers (the tier changed after it was asked): the owner asks again in the chat.
      // The agent says ": ask again" only for that case; an already signed raise is left as it is.
      const stale = request.choice.kind === "set_tier" && /: ask again\.?$/.test(text);
      setError(
        stale ? text.replace(/: ask again\.?$/, ". Ask for the raise again in the chat if you still want it.") : text,
      );
      onFailed();
    } finally {
      setBusy(null);
      setExpiresAt(null);
    }
  };

  const reject = async () => {
    if (!owner || !wallet.signMessage) return;
    setBusy("reject");
    setError(null);
    try {
      await rejectRequest(request.id, owner, wallet.signMessage);
      onDone({ text: "Turned down. Nothing was sent on chain." });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      onFailed();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card cardpad" data-card="request" id={requestAnchor(request.id)}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <b>
          {JOB_LABEL[request.job]} · {paper ? "needs your approval" : "needs your signature"}
        </b>
        <SourceTag source={paper ? "paper" : "devnet"} />
        {request.forced && <ForcedPill />}
      </div>
      {request.forced && (
        <span className="note">
          A rehearsal forced this move instead of the formula. The tier limit and your signature still apply, and it
          won’t be scored.
        </span>
      )}
      <span style={{ color: "var(--coral)" }}>
        {requestReasonText(request.reason, paper, request.choice)}
        {/* The owner's raise already says what was asked; the agent's detail says it again. */}
        {request.detail && request.reason !== "OwnerRaise" && request.reason !== "AgentPaused"
          ? ` · ${request.detail}`
          : ""}
      </span>
      <span className="note">{requestLimitNote(request, (n) => fineUsd(n, 0), paper)}</span>
      <span className="note" data-testid="tx-note">
        {paper
          ? "A paper hedge: approving records it, nothing is sent on chain."
          : left !== null
            ? `Fresh transaction in Phantom · valid for about ${left}s`
            : "Signing asks the agent for a fresh transaction first; it stays valid for about a minute."}
      </span>
      {!owner && <span className="note">Connect the owner’s Phantom wallet to answer.</span>}
      {error && (
        <span role="alert" style={{ color: "var(--coral)" }}>
          {error}
        </span>
      )}
      {gone && !busy ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span className="note">This request is no longer waiting for you.</span>
          <button type="button" className="btn sm" onClick={() => setError(null)}>
            Close
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="btn primary sm"
            disabled={!canSign || busy !== null}
            onClick={() => void sign()}
          >
            {busy === "sign" ? "Waiting for Phantom…" : paper ? "Approve in Phantom" : "Sign in Phantom"}
          </button>
          <button type="button" className="btn sm" disabled={!canReject || busy !== null} onClick={() => void reject()}>
            {busy === "reject" ? "Waiting for Phantom…" : "Reject"}
          </button>
        </div>
      )}
    </div>
  );
}
