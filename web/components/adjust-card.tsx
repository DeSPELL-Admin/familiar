"use client";

import type { Hex, TickRange, Tier } from "@familiar/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { usd } from "../lib/format.ts";
import {
  type AgentLine,
  adjustBadge,
  handedLines,
  type OwnerMovePlan,
  type OwnerMoveResult,
  type OwnerPrices,
  pickTicks,
  planOwnerMove,
  type RangeEdges,
  roundingSlack,
  sameTicks,
  sendOwnerMove,
} from "../lib/owner-moves.ts";
import { clearOwnerSession, ownerSessionHeader } from "../lib/owner-session.ts";
import { receiptOk, WalletStep } from "../lib/owner-wallet.ts";
import { sampleHistory } from "../lib/price-history.ts";
import type { PriceRange, RangeMode } from "../lib/range.ts";
import type { SignatureRequest } from "../lib/signatures.ts";
import type { VaultRef } from "../lib/vault-ref.ts";
import { useWallet } from "../lib/wallet.tsx";
import { Icon } from "./icons.tsx";
import { RangeCard } from "./range-card.tsx";
import { Limits, MoveSignCard, priceLabel, signMoveRequest, TxLink } from "./sign-card.tsx";

type Phase =
  | { at: "loading" }
  | { at: "failed"; why: string }
  | { at: "edit" }
  | { at: "sending" }
  | { at: "sent"; url: string | null; hash: Hex | null }
  | { at: "done"; url: string | null }
  | { at: "reverted"; url: string | null }
  | { at: "handed"; request: SignatureRequest }
  | { at: "cancelled" };

type Note = { text: string; dim?: boolean | undefined };
type Line = AgentLine;

const PLAN_DELAY_MS = 400;

const rangeLabel = (r: { min: number; max: number }) => `${priceLabel(r.min)} – ${priceLabel(r.max)}`;

/**
 * "Adjust the range" (design gap #5): the range card the owner moves, checked against the tier by the server as they
 * go. Within the tier the agent wallet moves it at once, without a signature; past it the owner signs it in MetaMask
 * (the request then shows as the signature card, with Shrink to fit and Reject), or shrinks it to what the agents may
 * do alone. A new width always needs the signature: the agents keep the owner's width.
 */
export function AdjustCard({
  vref,
  tier,
  request,
  onRequest,
  onSay,
  onMoved,
}: {
  vref: VaultRef;
  tier: Tier;
  /** The request this card handed over, as the screen's list has it now. */
  request: SignatureRequest | undefined;
  onRequest(record: SignatureRequest): void;
  onSay(lines: Line[]): void;
  /** The agent's move within the tier landed on chain: the position card reads the new range. */
  onMoved(): void;
}) {
  const wallet = useWallet();
  const owner = vref.stored?.owner as Hex | undefined;
  const [phase, setPhase] = useState<Phase>({ at: "loading" });
  const [base, setBase] = useState<OwnerMovePlan | null>(null);
  const [range, setRange] = useState<PriceRange | null>(null);
  // The owner's own prices, edge by edge: the boxes show the plan's range instead once it is in.
  const [intent, setIntent] = useState<OwnerPrices | null>(null);
  const [mode, setMode] = useState<RangeMode>("custom");
  const [target, setTarget] = useState<TickRange | null>(null);
  const [plan, setPlan] = useState<OwnerMovePlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [prices, setPrices] = useState<number[] | null>(null);
  const session = useRef<Promise<string> | null>(null);
  const stop = useRef<AbortController | null>(null);
  // The drag under way: the range RangeCard says it started from, and the card's range and ticks then.
  const dragFrom = useRef<{ from: PriceRange; edges: RangeEdges } | null>(null);

  useEffect(() => {
    const c = new AbortController();
    stop.current = c;
    return () => c.abort();
  }, []);

  /**
   * The owner's session for this vault: the one kept, or one signed now (once, good for 24 hours). Calls made while
   * the wallet is asking share that one prompt.
   */
  function ownerHeader(): Promise<string> {
    if (!owner) return Promise.reject(new Error("this vault is not on chain"));
    session.current ??= ownerSessionHeader(wallet, vref.chain, vref.vault as Hex, owner, () =>
      setNote({ text: "Sign in to this vault in MetaMask: once, good for 24 hours.", dim: true }),
    ).then(
      (header) => {
        setNote(null);
        return header;
      },
      (error: unknown) => {
        session.current = null;
        throw error;
      },
    );
    return session.current;
  }
  /** 401/403 is the session: forget it, so the next try signs a new one. */
  function refused(answer: { status: number; error: string }): Error {
    if (answer.status === 401 || answer.status === 403) {
      clearOwnerSession(vref.chain, vref.vault as Hex);
      session.current = null;
    }
    return new Error(answer.error);
  }

  // The card starts from the range the vault has now, read from the chain.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, when the card opens
  useEffect(() => {
    void (async () => {
      try {
        const answer = await planOwnerMove(vref.chain, vref.vault, null, await ownerHeader());
        if (stop.current?.signal.aborted) return;
        if (!answer.ok) throw refused(answer);
        const now = answer.value;
        setBase(now);
        setPlan(now);
        setTarget(now.from);
        setRange({ lo: now.view.from.min, hi: now.view.from.max });
        setIntent({ range: { lo: now.view.from.min, hi: now.view.from.max }, half: null });
        setPrices(sampleHistory(now.view.price, `${vref.chain}:${vref.vault}`));
        setPhase({ at: "edit" });
      } catch (e) {
        if (stop.current?.signal.aborted) return;
        setPhase({
          at: "failed",
          why: e instanceof WalletStep ? e.message : e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }, []);

  // Each new pick is checked against the tier on the server, a moment after the owner stops moving it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the target's ticks are the key
  useEffect(() => {
    if (!base || !target || phase.at !== "edit") return;
    if (sameTicks(target, base.from)) {
      setPlan(base);
      setRange({ lo: base.view.from.min, hi: base.view.from.max });
      setPlanning(false);
      return;
    }
    setPlanning(true);
    let gone = false;
    const timer = setTimeout(async () => {
      try {
        const answer = await planOwnerMove(vref.chain, vref.vault, target, await ownerHeader());
        if (gone) return;
        if (!answer.ok) throw refused(answer);
        setPlan(answer.value);
        // The boxes show what would be sent: the edges on the ticks the plan moves to.
        setRange({ lo: answer.value.view.to.min, hi: answer.value.view.to.max });
        setNote(null);
      } catch (e) {
        if (gone) return;
        setPlan(null);
        setNote({ text: e instanceof Error ? e.message : String(e) });
      } finally {
        if (!gone) setPlanning(false);
      }
    }, PLAN_DELAY_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [base, target?.tickLower, target?.tickUpper, phase.at]);

  const handed = phase.at === "handed" ? (request?.id === phase.request.id ? request : phase.request) : null;
  // Once the handed request ends, Kit says how (once).
  const said = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the handed request's status is the key
  useEffect(() => {
    if (!handed || !base || said.current) return;
    const lines = handedLines(handed, base.view.from, tier, rangeLabel);
    if (lines.length === 0) return;
    said.current = true;
    onSay(lines);
  }, [handed?.status, handed?.via]);
  if (handed) return <MoveSignCard request={handed} onUpdate={onRequest} />;

  if (phase.at === "loading" || !base || !range) {
    return (
      <div className="card cardpad signc" data-card="adjust" data-tone="wait">
        <div className="signnote dim">
          {phase.at === "failed" ? `Could not read the vault's range: ${phase.why}` : "Reading the vault's range…"}
        </div>
      </div>
    );
  }

  const dp = vref.pool.priceDecimals;
  const pool = { ...vref.pool, price: base.view.price };
  const label = rangeLabel;
  const editing = phase.at === "edit";
  const kind = adjustBadge(plan);
  const fresh = plan !== null && target !== null && sameTicks(plan.to, target) && !planning;

  function pick(r: PriceRange, m: RangeMode, from?: PriceRange) {
    setMode(m);
    if (!base || !range || !target || !intent) return;
    // A drag's first event: the ticks the card had where it started. Every event of the drag counts from there.
    if (!from) dragFrom.current = null;
    else if (dragFrom.current?.from !== from) dragFrom.current = { from, edges: { range: from, ticks: target } };
    // The vault's own pool (from the server), so its token order and spacing are the chain's, not a copied record's.
    const spacing = base.pool.tickSpacing;
    const now = { range: { lo: base.view.from.min, hi: base.view.from.max }, ticks: base.from };
    const slack = roundingSlack(base.view.price, dp, spacing);
    let next: ReturnType<typeof pickTicks>;
    try {
      next = pickTicks(base.pool, {
        now,
        shown: { range, ticks: target },
        intent,
        picked: r,
        drag: dragFrom.current?.edges,
        decimals: dp,
        slack,
      });
    } catch {
      // A range the pool cannot take (0 or below): the card keeps the last one.
      return;
    }
    setIntent(next.owner);
    setTarget(next.ticks);
    // No edge crossed a tick: the boxes stay on the range the plan already has.
    setRange(plan && sameTicks(next.ticks, plan.to) ? { lo: plan.view.to.min, hi: plan.view.to.max } : r);
  }

  async function landed(result: Extract<OwnerMoveResult, { via: "alone" }>, to: { min: number; max: number }) {
    const { explorerUrl: url, txHash: hash } = result.execution;
    setPhase({ at: "sent", url, hash });
    if (!hash) return;
    try {
      const ok = await receiptOk(hash, vref.chain, { signal: stop.current?.signal });
      setPhase({ at: ok ? "done" : "reverted", url });
      if (ok) onMoved();
      onSay(
        ok
          ? [
              { agent: "kit", text: `Moved to ${label(to)}. Inside Tier ${tier}, so no signature.` },
              { agent: "nyx", text: "Your call. The next council starts from here." },
            ]
          : [{ agent: "kit", text: "The move failed on chain, so the range stays where it was." }],
      );
    } catch (e) {
      if (stop.current?.signal.aborted) return;
      // It was sent: the badge says so, and the owner opens the transaction to see how it ended.
      setNote({ text: e instanceof WalletStep ? e.message : "Could not check the transaction: open it below." });
    }
  }

  /** Sends the planned move: the agent wallet alone within the tier, or a signature request for the owner. */
  async function send(signNow: boolean) {
    if (!plan || !fresh) return;
    const to = plan.view.to;
    setBusy(true);
    setNote(null);
    setPhase({ at: "sending" });
    try {
      const answer = await sendOwnerMove(vref.chain, vref.vault, plan.to, await ownerHeader());
      // No answer is not a refusal: the server may have sent it before the page stopped waiting.
      if (!answer.ok && (answer.status === 0 || answer.status === 502)) {
        throw new Error(`${answer.error}. The move may still have gone through: look at the range before trying again`);
      }
      if (!answer.ok) throw refused(answer);
      const result = answer.value;
      if (result.via === "alone") {
        await landed(result, to);
        return;
      }
      // The signature card takes it from here (it shows the wallet's answer, Shrink to fit and Reject).
      onRequest(result.request);
      setPhase({ at: "handed", request: result.request });
      if (signNow) await signMoveRequest(wallet, result.request, onRequest);
    } catch (e) {
      setPhase({ at: "edit" });
      setNote({ text: e instanceof WalletStep ? e.message : e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  function shrink() {
    const fit = plan?.fit;
    if (!fit) return;
    dragFrom.current = null;
    setRange({ lo: fit.view.to.min, hi: fit.view.to.max });
    setIntent({ range: { lo: fit.view.to.min, hi: fit.view.to.max }, half: null });
    setMode("custom");
    setTarget(fit.to);
  }

  /** Nothing is sent: the card goes back to the range the vault keeps. */
  function cancel() {
    if (!base) return;
    dragFrom.current = null;
    setRange({ lo: base.view.from.min, hi: base.view.from.max });
    setIntent({ range: { lo: base.view.from.min, hi: base.view.from.max }, half: null });
    setMode("custom");
    setTarget(base.from);
    setPlan(base);
    setNote(null);
    setPhase({ at: "cancelled" });
    onSay([{ agent: "kit", text: `Kept ${label(base.view.from)}.` }]);
  }

  const badge: ReactNode =
    phase.at === "done" ? (
      <span className="pill mint">
        <Icon.check />
        Done · no signature
      </span>
    ) : phase.at === "sent" ? (
      <span className="pill amber">Sent · no signature</span>
    ) : phase.at === "sending" ? (
      <span className="pill amber">Sending · no signature</span>
    ) : phase.at === "reverted" ? (
      <span className="pill coral">Failed on chain</span>
    ) : phase.at === "cancelled" ? (
      <span className="pill grey">Cancelled</span>
    ) : planning ? (
      <span className="pill grey">Checking…</span>
    ) : kind === "none" ? (
      <span className="pill grey">No change</span>
    ) : kind === "alone" ? (
      <span className="pill mint">Within Tier {tier}</span>
    ) : (
      <span className="pill amber">Needs your signature</span>
    );

  const revert = plan?.view.violation ?? null;
  const url = phase.at === "sent" || phase.at === "done" || phase.at === "reverted" ? phase.url : null;
  const actions = editing ? (
    <div className="acts" data-adjust-actions>
      {kind === "alone" && (
        <button
          type="button"
          className={`btn primary${busy ? " pending" : ""}`}
          disabled={busy || !fresh}
          onClick={() => void send(false)}
        >
          <Icon.check />
          Apply · no signature
        </button>
      )}
      {kind === "sign" && (
        <>
          <button
            type="button"
            className={`btn primary${busy ? " pending" : ""}`}
            disabled={busy || !fresh}
            onClick={() => void send(true)}
          >
            <Icon.lock />
            Sign in MetaMask
          </button>
          {plan?.fit && (
            <button type="button" className="btn" disabled={busy || !fresh} onClick={shrink}>
              Shrink to fit
            </button>
          )}
        </>
      )}
      <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} disabled={busy} onClick={cancel}>
        Cancel
      </button>
    </div>
  ) : url ? (
    <div className="links">
      <TxLink chain={vref.chain} url={url} />
    </div>
  ) : null;

  return (
    <div className="adjc" data-card="adjust" data-phase={phase.at} data-badge={kind}>
      <RangeCard
        pool={pool}
        prices={prices}
        range={range}
        mode={mode}
        locked={!editing || busy}
        sample
        onChange={pick}
        onUse={() => {}}
        title="Adjust range"
        badge={badge}
        now={{ lo: base.view.from.min, hi: base.view.from.max }}
        actions={actions}
      >
        {plan && !plan.same && <Limits view={plan.view} />}
        {editing && plan && !plan.same && !planning && (
          <div className={`simrow${plan.alone ? " ok" : ""}`} data-why>
            <code className="tool">simulate_move</code>
            {plan.alone ? (
              <span>
                Goes through alone: swap <b>{usd(plan.view.swap, 0)}</b> ≤ Tier {tier}{" "}
                <b>{usd(plan.view.swapMax, 0)}</b>
              </span>
            ) : revert ? (
              <>
                <span>Without your signature it reverts:</span>
                <code className="err">{revert.error}</code>
                <span>{revert.reason}</span>
              </>
            ) : (
              <span>
                Within Tier {tier}, but it comes to you: {plan.reason}
              </span>
            )}
          </div>
        )}
        {editing && plan && !plan.alone && !plan.same && !plan.fit && plan.fitReason && !planning && (
          <div className="signnote dim" data-fit-reason>
            Nothing smaller fits: {plan.fitReason}.
          </div>
        )}
        {note && <div className={`signnote${note.dim ? " dim" : ""}`}>{note.text}</div>}
        {editing && <div className="note">Sample 7-day prices until the price replayer is connected</div>}
      </RangeCard>
    </div>
  );
}
