"use client";

import { CHAINS, type ChainKey } from "@familiar/shared";
import { type ReactNode, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createCardMemory } from "../lib/card-memory.ts";
import { fmt, usd } from "../lib/format.ts";
import { clearOwnerSession, ownerSessionHeader } from "../lib/owner-session.ts";
import { ownerOn, signTypedData, WalletStep } from "../lib/owner-wallet.ts";
import { sampleHistory } from "../lib/price-history.ts";
import { chartWindow, priceBars } from "../lib/range.ts";
import {
  type CardState,
  cardState,
  countdownText,
  type FitPlan,
  isLive,
  type MoveView,
  previewFit,
  rejectRequest,
  type SignatureRequest,
  secondsLeft,
  sendFit,
  submitSignature,
} from "../lib/signatures.ts";
import { useWallet } from "../lib/wallet.tsx";
import { Icon } from "./icons.tsx";
import { PRICE_BINS, PriceBars } from "./price-bars.tsx";
import { ChainLogo } from "./tokens.tsx";
import "./sign-card.css";

/** The clock, ticking every second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** Price text that reads at any level: 2,512 for ETH, 0.2814 for HBAR. */
export function priceLabel(n: number): string {
  const abs = Math.abs(n);
  return fmt(n, abs >= 100 ? 0 : abs >= 1 ? 2 : 4);
}

export function explorerLabel(chain: ChainKey): string {
  return chain === "hedera-testnet" ? "HashScan tx" : "Uniscan tx";
}

/** "Expires in 09:42". */
export function Expires({ seconds }: { seconds: number }) {
  return (
    <span className="expires" data-expires={seconds}>
      Expires in <span className="cd">{countdownText(seconds)}</span>
    </span>
  );
}

/**
 * The frame every signature card shares: the move over the limit and the owner's tier raise (DES-829 "the same
 * card"). `tone` colours the border: waiting, done, or nothing happened.
 */
export function SignFrame({
  card,
  tone,
  chain,
  title,
  badge,
  current,
  children,
  note,
  actions,
  links,
}: {
  card: string;
  tone: "wait" | "done" | "no";
  chain: ChainKey;
  title: string;
  badge: ReactNode;
  current?: ReactNode;
  children: ReactNode;
  note?: { text: string; dim?: boolean } | null;
  actions?: ReactNode;
  links?: ReactNode;
}) {
  return (
    <div className={`card cardpad signc ${tone === "wait" ? "" : tone}`} data-card={card} data-tone={tone}>
      <div className="hd">
        <ChainLogo chain={chain} size={20} />
        <b>{title}</b>
        {badge}
        {current && <span className="cur num">{current}</span>}
      </div>
      {children}
      {note && <div className={`signnote${note.dim ? " dim" : ""}`}>{note.text}</div>}
      {actions && <div className="acts">{actions}</div>}
      {links && <div className="links">{links}</div>}
    </div>
  );
}

export function TxLink({ chain, url }: { chain: ChainKey; url: string }) {
  return (
    <a className="link" href={url} target="_blank" rel="noreferrer">
      <ChainLogo chain={chain} size={14} />
      {explorerLabel(chain)}
      <Icon.ext />
    </a>
  );
}

const W = 720;
const H = 96;

/**
 * Today's range (dashed, "Now"), the plan on top of it, and the pool price. Read-only. Under them the 7-day
 * time-at-price bars of the vault's "Set price range" card, from the same prices as the vault's "Adjust the range"
 * (`historyKey`); without prices the strip is drawn as before, framed on the two ranges alone.
 */
export function RangeStrip({
  view,
  plan,
  faded,
  historyKey,
}: {
  view: MoveView;
  plan: { min: number; max: number };
  faded: boolean;
  historyKey?: string;
}) {
  const prices = useMemo(
    () => (historyKey && view.price > 0 ? sampleHistory(view.price, historyKey) : []),
    [view.price, historyKey],
  );
  const target = { lo: plan.min, hi: plan.max };
  let lo: number;
  let hi: number;
  if (prices.length > 0) {
    ({ min: lo, max: hi } = chartWindow(view.price, target, { lo: view.from.min, hi: view.from.max }));
  } else {
    const points = [view.from.min, view.from.max, plan.min, plan.max, view.price];
    const lo0 = Math.min(...points);
    const hi0 = Math.max(...points);
    const pad = (hi0 - lo0) * 0.25 || view.price * 0.01;
    lo = lo0 - pad;
    hi = hi0 + pad;
  }
  const bars = priceBars(prices, lo, hi, PRICE_BINS, H - 18);
  const x = (p: number) => ((p - lo) / (hi - lo)) * W;
  const box = (a: number, b: number) => ({ x: Math.min(x(a), x(b)), width: Math.abs(x(b) - x(a)) });
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => lo + t * (hi - lo));
  return (
    <div className="strip">
      <svg
        width="100%"
        viewBox={`0 0 ${W} ${H + 22}`}
        role="img"
        aria-label={
          bars.length > 0
            ? "Today's range and the planned range, over the time spent at each price in the last 7 days"
            : "Today's range and the planned range"
        }
      >
        <rect
          {...box(view.from.min, view.from.max)}
          y={0}
          height={H}
          fill="rgba(255,255,255,.025)"
          stroke="var(--muted)"
          strokeOpacity={0.5}
          strokeDasharray="4 4"
        />
        <text x={box(view.from.min, view.from.max).x + 6} y={13} fill="var(--muted)" fontSize={11}>
          Now
        </text>
        <rect
          {...box(plan.min, plan.max)}
          y={0}
          height={H}
          fill={faded ? "rgba(255,138,61,.04)" : bars.length > 0 ? "rgba(255,138,61,.07)" : "rgba(255,138,61,.14)"}
        />
        <PriceBars bars={bars} width={W} height={H} range={target} faded={faded} />
        {[plan.min, plan.max].map((p) => (
          <line
            key={p}
            x1={x(p)}
            x2={x(p)}
            y1={0}
            y2={H}
            stroke="var(--ember)"
            strokeWidth={2}
            strokeOpacity={faded ? 0.45 : 1}
            data-edge
          />
        ))}
        <line x1={x(view.price)} x2={x(view.price)} y1={-4} y2={H} stroke="var(--text)" strokeDasharray="3 3" />
        <line x1={0} x2={W} y1={H} y2={H} stroke="var(--line)" />
        {ticks.map((t) => (
          <text key={t} x={x(t)} y={H + 16} fill="var(--dim)" fontSize={11} textAnchor="middle">
            {priceLabel(t)}
          </text>
        ))}
      </svg>
    </div>
  );
}

function Meter({
  value,
  max,
  over,
  color = "var(--ember)",
}: {
  value: number;
  max: number;
  over?: boolean;
  color?: string;
}) {
  const width = max > 0 ? Math.min(100, (value / max) * 100) : over ? 100 : 0;
  return (
    <div className="meter">
      <i style={{ width: `${width}%`, background: over ? "var(--coral)" : color }} />
    </div>
  );
}

/** Swap, shift and wait against the tier, from the executor's limit check. */
export function Limits({ view }: { view: MoveView }) {
  const swapOver = view.violation !== null && view.swap > view.swapMax + 1e-9;
  const shiftOver = view.shift > view.shiftMax + 1e-9;
  return (
    <div className="rlims" data-limits>
      <div>
        <div className="l">
          Swap to rebalance
          <b className={swapOver ? "over" : ""}>
            {usd(view.swap, 0)} / {usd(view.swapMax, 0)}
          </b>
        </div>
        <Meter value={view.swap} max={view.swapMax} over={swapOver} />
      </div>
      <div>
        <div className="l">
          Shift
          <b className={shiftOver ? "over" : ""}>
            {view.shift.toFixed(2)}× / {view.shiftMax}×
          </b>
        </div>
        <Meter value={view.shift} max={view.shiftMax} over={shiftOver} />
      </div>
      <div>
        <div className="l">
          Wait between
          <b className={view.cooldownLeft > 0 ? "over" : ""}>
            {view.cooldown === 0 ? "—" : view.cooldownLeft > 0 ? `${countdownText(view.cooldownLeft)} left` : "passed"}
          </b>
        </div>
        <Meter value={view.cooldown ? view.cooldown - view.cooldownLeft : 0} max={view.cooldown} color="var(--lilac)" />
      </div>
    </div>
  );
}

const BADGE: Record<Exclude<CardState, "waiting">, { cls: string; text: string; check?: boolean }> = {
  "sending-signed": { cls: "amber", text: "Signed · sending" },
  "sending-alone": { cls: "amber", text: "Sending · no signature" },
  signed: { cls: "mint", text: "Signed · done", check: true },
  alone: { cls: "mint", text: "Done alone", check: true },
  reverted: { cls: "coral", text: "Failed on chain · holding" },
  rejected: { cls: "grey", text: "Rejected · holding" },
  expired: { cls: "grey", text: "Expired · holding" },
  replaced: { cls: "grey", text: "Replaced · the vault moved" },
};

type Busy = "sign" | "fit" | "do" | "reject";
type Note = { text: string; dim?: boolean };

/** Each card's busy step, note and shrunk move, by request id: they survive the card moving into its meeting. */
const memory = createCardMemory<Busy, Note, FitPlan>();

function useCardMemory(id: string) {
  const subscribe = useCallback((listener: () => void) => memory.subscribe(id, listener), [id]);
  const kept = useSyncExternalStore(
    subscribe,
    () => memory.get(id),
    () => memory.get(id),
  );
  return {
    ...kept,
    setBusy: (busy: Busy | null) => memory.set(id, { busy }),
    setNote: (note: Note | null) => memory.set(id, { note }),
    setFit: (fit: FitPlan | null) => memory.set(id, { fit }),
  };
}

/** The card's busy step and the wallet's last word while it runs, kept by request id. */
async function runFor(id: string, kind: Busy, step: () => Promise<void>): Promise<boolean> {
  memory.set(id, { busy: kind, note: null });
  try {
    await step();
    return true;
  } catch (e) {
    memory.set(id, {
      note:
        e instanceof WalletStep
          ? { text: e.message, dim: e.closed }
          : { text: e instanceof Error ? e.message : String(e) },
    });
    return false;
  } finally {
    memory.set(id, { busy: null });
  }
}

/**
 * The owner signs a move request in MetaMask and the server sends it. The card for that request shows the step and the
 * wallet's answer, wherever it is: "Sign in MetaMask" on the card, or "Adjust the range" handing its request over.
 */
export function signMoveRequest(
  wallet: ReturnType<typeof useWallet>,
  request: SignatureRequest,
  onUpdate: (record: SignatureRequest) => void,
): Promise<boolean> {
  const move = request.move;
  if (!move) return Promise.resolve(false);
  return runFor(request.id, "sign", async () => {
    const account = await ownerOn(wallet, request.owner, request.chain, move.typedData.domain.chainId);
    const signature = await signTypedData(account, move.typedData);
    const answer = await submitSignature(request.id, signature);
    if (!answer.ok) throw new Error(answer.error);
    onUpdate(answer.value);
  });
}

/**
 * The card for a move over the tier's limits (DES-829): the plan against today's range, the limits it breaks and what
 * the vault answers without a signature. The owner signs it in MetaMask, shrinks it to what the agents may do alone
 * ("Do it · no signature"), or rejects it; it expires at the request's deadline.
 */
export function MoveSignCard({
  request,
  onUpdate,
}: {
  request: SignatureRequest;
  onUpdate(record: SignatureRequest): void;
}) {
  const wallet = useWallet();
  const now = useNow(isLive(request));
  const { busy, note, fit, setNote, setFit } = useCardMemory(request.id);
  const move = request.move;
  if (!move) return null;
  const state = cardState(request, now);
  const waiting = state === "waiting";
  // What the card shows: the shrunk move once the owner asked for it (or the agent sent it), else Kit's plan.
  const shrunk = waiting ? fit : request.via === "alone" ? request.fit : null;
  // Null when the server could not read the pool's tokens: the card shows the move in ticks.
  const view = shrunk?.view ?? move.view;
  const plan = view?.to ?? null;
  const tone =
    waiting || state.startsWith("sending") ? "wait" : state === "signed" || state === "alone" ? "done" : "no";
  const left = secondsLeft(request.deadline, now);

  const run = (kind: Busy, step: () => Promise<void>) => runFor(request.id, kind, step);
  const sign = () => signMoveRequest(wallet, request, onUpdate);
  // Rejecting and Shrink to fit answer for the owner without their signature, so the server takes the owner's session
  // for the vault (DES-861): the one kept since the vault's creation or an earlier answer, or one signed now.
  const session = async () => {
    const header = await ownerSessionHeader(wallet, request.chain, request.vault, request.owner, () =>
      setNote({ text: "Sign in to this vault in MetaMask: once, good for 24 hours.", dim: true }),
    );
    setNote(null);
    return header;
  };
  // On these routes 401/403 is always the session: the server refused the kept one (its clock, or the vault changed
  // hands). Forget it, so the next try signs a new one instead of sending the refused one until it ends.
  const refused = (answer: { status: number; error: string }) => {
    if (answer.status === 401 || answer.status === 403) clearOwnerSession(request.chain, request.vault);
    return new Error(answer.error);
  };
  const shrink = () =>
    run("fit", async () => {
      const answer = await previewFit(request.id, await session());
      if (!answer.ok) throw refused(answer);
      if (answer.value.fit) setFit(answer.value.fit);
      else setNote({ text: `Nothing smaller fits: ${answer.value.reason ?? "no move within the tier"}.` });
    });
  const doIt = (to: FitPlan["to"]) =>
    run("do", async () => {
      const answer = await sendFit(request.id, to, await session());
      if (!answer.ok) {
        // The vault moved or the wait started since the preview: the owner looks at a fresh one.
        setFit(null);
        throw refused(answer);
      }
      onUpdate(answer.value);
    });
  const reject = () =>
    run("reject", async () => {
      const answer = await rejectRequest(request.id, await session());
      if (!answer.ok) throw refused(answer);
      onUpdate(answer.value);
    });

  const badge = waiting ? (
    shrunk ? (
      <span className="pill mint">Within Tier {request.fromTier}</span>
    ) : (
      <span className="pill amber">Needs your signature</span>
    )
  ) : (
    <span className={`pill ${BADGE[state].cls}`}>
      {BADGE[state].check && <Icon.check />}
      {BADGE[state].text}
    </span>
  );
  const unit = view ? `${view.quote} per ${view.base}` : "";
  const revert = request.revert ?? move.view?.violation ?? null;
  const lock = busy !== null;
  const why = request.reasons[0];

  return (
    <SignFrame
      card="move-sign"
      tone={tone}
      chain={request.chain}
      title="Move range"
      badge={badge}
      current={
        view ? (
          <>
            Current <b>{priceLabel(view.price)}</b> {unit}
          </>
        ) : undefined
      }
      note={
        note ??
        (state === "reverted" || state === "replaced" ? (request.detail ? { text: request.detail } : null) : null)
      }
      actions={
        waiting ? (
          <>
            {shrunk ? (
              <>
                <button
                  type="button"
                  className={`btn primary${busy === "do" ? " pending" : ""}`}
                  disabled={lock}
                  onClick={() => void doIt(shrunk.to)}
                >
                  <Icon.check />
                  Do it · no signature
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={lock}
                  onClick={() => {
                    setFit(null);
                    setNote(null);
                  }}
                >
                  Back to the plan
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={`btn primary${busy === "sign" ? " pending" : ""}`}
                  disabled={lock}
                  onClick={() => void sign()}
                >
                  <Icon.lock />
                  Sign in MetaMask
                </button>
                {/* A move within the tier came for another reason (no fresh reference): only signed or rejected. */}
                {move.overLimit && (
                  <button
                    type="button"
                    className={`btn${busy === "fit" ? " pending" : ""}`}
                    disabled={lock}
                    onClick={() => void shrink()}
                  >
                    Shrink to fit
                  </button>
                )}
              </>
            )}
            <button type="button" className="btn ghost" disabled={lock} onClick={() => void reject()}>
              Reject
            </button>
            <Expires seconds={left} />
          </>
        ) : null
      }
      links={request.explorerUrl ? <TxLink chain={request.chain} url={request.explorerUrl} /> : null}
    >
      {view && plan ? (
        <>
          <RangeStrip
            view={view}
            plan={plan}
            faded={state === "rejected" || state === "expired" || state === "replaced"}
            historyKey={`${request.chain}:${request.vault}`}
          />
          <div className="mm">
            <div className="pricebox">
              <small>Min price</small>
              <span className="v" data-price="min">
                {priceLabel(plan.min)}
              </span>
              <span className="unit">{unit}</span>
            </div>
            <div className="pricebox">
              <small>Max price</small>
              <span className="v" data-price="max">
                {priceLabel(plan.max)}
              </span>
              <span className="unit">{unit}</span>
            </div>
          </div>
          <Limits view={view} />
        </>
      ) : (
        <div className="signnote dim" data-no-view>
          The pool's prices did not load, so here is the move in ticks: {move.from.tickLower}..{move.from.tickUpper} →{" "}
          {move.to.tickLower}..{move.to.tickUpper}. Your signature covers exactly this move.
        </div>
      )}
      {waiting &&
        (shrunk ? (
          <div className="simrow ok">
            <code className="tool">simulate_move</code>
            <span>
              Goes through alone: swap <b>{usd(shrunk.view.swap, 0)}</b> ≤ Tier {request.fromTier}{" "}
              <b>{usd(shrunk.view.swapMax, 0)}</b>
            </span>
          </div>
        ) : revert ? (
          <div className="simrow">
            <code className="tool">simulate_move</code>
            <span>Without your signature it reverts:</span>
            <code className="err">{revert.error}</code>
            <span>{revert.reason}</span>
          </div>
        ) : (
          !move.overLimit &&
          why && (
            <div className="simrow" data-why>
              <span>Within Tier {request.fromTier}, but it comes to you:</span>
              <span>{why}</span>
            </div>
          )
        ))}
      {!waiting && (state === "signed" || state === "sending-signed") && (
        <div className="signnote dim">
          {CHAINS[request.chain].name}: the agent wallet sent your signed move; the hook checks your signature on chain.
        </div>
      )}
    </SignFrame>
  );
}
