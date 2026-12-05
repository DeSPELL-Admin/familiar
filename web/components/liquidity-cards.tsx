"use client";

import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { type Amounts, depositValue, exceedsBalance } from "../lib/deposit.ts";
import { amount, usd } from "../lib/format.ts";
import type { Call, PoolDeployment } from "../lib/onchain.ts";
import {
  BPS,
  depositSteps,
  isFlowCall,
  type OwnerStep,
  type PoolRange,
  pairedAmounts,
  percentBps,
  previewWithdraw,
  publicRead,
  rangeSplit,
  readHoldings,
  readPoolRange,
  revokeAgentCall,
  type VaultHoldings,
  type WithdrawPreview,
  withdrawCall,
} from "../lib/owner-liquidity.ts";
import { ownerOn, receiptOk, sendCall, WalletStep } from "../lib/owner-wallet.ts";
import type { PoolOption } from "../lib/pools.ts";
import { explorerTxUrl } from "../lib/raise-signer.ts";
import { readTokenBalances } from "../lib/token-balances.ts";
import type { WalletState } from "../lib/wallet.tsx";
import { AmountInput } from "./cards.tsx";
import { Icon } from "./icons.tsx";
import { SignFrame, TxLink } from "./sign-card.tsx";
import { TokenIcon } from "./tokens.tsx";

/** What the cards need to know about the vault (DES-890): its pool, contracts and owner. */
export interface LiquidityTarget {
  chain: ChainKey;
  vault: Hex;
  owner: Hex;
  pool: PoolOption;
  deployment: PoolDeployment;
  /** The range on screen (the card header), e.g. "2,375 – 2,625". */
  range: string;
}

/** What went out, for the council's follow-up lines. */
export interface LiquidityDone {
  op: "add" | "remove" | "close";
  /** [base, quote] that moved (into the vault for add, to the wallet otherwise). */
  amounts: Amounts;
  /** Fees in what reached the wallet, in USD, when the preview knew them. */
  fees: number | null;
  /** The share removed, 1–10000 bps (remove only). */
  shareBps?: number;
  /** USD value at the vault's price. */
  value: number;
  /** The deposit and withdrawal transactions sent (the position card waits for the explorer to show them). */
  flowTxs: Hex[];
}

type Phase = "edit" | "sending" | "done" | "cancel";

/** A transaction MetaMask sent whose outcome the card could not see yet, and the steps after it. */
interface Pending {
  hash: Hex;
  steps: OwnerStep[];
  index: number;
}

type Sent = { ok: true } | { ok: false; note: string; pending: Pending | null };

interface SendHandlers {
  signal: AbortSignal;
  onStep(label: string, n: number, of: number): void;
  onSent(url: string): void;
  /** A step whose receipt was seen going through. */
  onConfirmed(hash: Hex, call: Call): void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The owner's transactions one after another through MetaMask, each waited for on the chain. When one was sent but
 * its receipt could not be seen (another network, a slow chain), it comes back as `pending`: the card checks that hash
 * again instead of sending the transaction a second time. `resume` continues from such a pending transaction.
 */
async function sendSteps(
  wallet: WalletState,
  t: LiquidityTarget,
  steps: OwnerStep[],
  h: SendHandlers,
  resume?: Pending,
): Promise<Sent> {
  const all = resume ? resume.steps : steps;
  let from = 0;
  if (resume) {
    const out = await confirm(t, resume, h.signal);
    if (out) return out;
    const step = resume.steps[resume.index];
    if (step) h.onConfirmed(resume.hash, step.call);
    from = resume.index + 1;
  }
  for (let i = from; i < all.length; i++) {
    const step = all[i];
    if (!step) break;
    if (h.signal.aborted) return { ok: false, note: "Stopped.", pending: null };
    h.onStep(step.label, i + 1, all.length);
    let hash: Hex;
    try {
      const account = await ownerOn(wallet, t.owner, t.chain, CHAINS[t.chain].chainId);
      hash = await sendCall(account, { to: step.call.to, data: step.call.data });
    } catch (e) {
      return { ok: false, note: e instanceof WalletStep ? e.message : message(e), pending: null };
    }
    h.onSent(explorerTxUrl(t.chain, hash));
    const out = await confirm(t, { hash, steps: all, index: i }, h.signal);
    if (out) return out;
    h.onConfirmed(hash, step.call);
  }
  return { ok: true };
}

/** Waits for a sent step: null when it went through (and the RPC shows it), else what the card says. */
async function confirm(t: LiquidityTarget, p: Pending, signal: AbortSignal): Promise<Sent | null> {
  const step = p.steps[p.index];
  const label = step?.label ?? "The transaction";
  try {
    if (!(await receiptOk(p.hash, t.chain, { signal }))) {
      return { ok: false, note: `${label} reverted on chain; nothing after it was sent.`, pending: null };
    }
  } catch (e) {
    return { ok: false, note: `${label} was sent. ${message(e)}`, pending: p };
  }
  // The next transaction is estimated by whichever node answers: wait until the chain's RPC shows this one.
  if (step?.settled && p.index < p.steps.length - 1) await settle(step.settled, signal);
  return null;
}

/** Polls `check` until it holds or 30 seconds pass (then the next step goes anyway, and says so if it fails). */
async function settle(check: () => Promise<boolean>, signal: AbortSignal): Promise<void> {
  const end = Date.now() + 30_000;
  while (Date.now() < end && !signal.aborted) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/**
 * A card's sending state. `send` builds the steps (reads included, so the button is off from the first click) and
 * runs them, or with no plan checks the pending transaction again; it says whether all went through. A second click
 * while one runs does nothing, and leaving the page stops it before anything else is asked of MetaMask. A plan that
 * throws puts its message on the card.
 */
function useSender(wallet: WalletState, t: LiquidityTarget) {
  const [phase, setPhase] = useState<Phase>("edit");
  const [note, setNote] = useState<string | null>(null);
  const [step, setStep] = useState<{ label: string; n: number; of: number } | null>(null);
  const [links, setLinks] = useState<string[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const stop = useRef<AbortController | null>(null);
  const busy = useRef(false);
  /** Deposit and withdrawal transactions this card sent that went through, for `LiquidityDone.flowTxs`. */
  const flows = useRef<Hex[]>([]);
  useEffect(() => () => stop.current?.abort(), []);

  async function send(plan: (() => Promise<OwnerStep[]>) | null): Promise<boolean> {
    if (busy.current) return false;
    busy.current = true;
    try {
      return await run(plan);
    } finally {
      busy.current = false;
    }
  }

  async function run(plan: (() => Promise<OwnerStep[]>) | null): Promise<boolean> {
    const ctl = new AbortController();
    stop.current = ctl;
    setPhase("sending");
    setNote(null);
    let steps: OwnerStep[] | null = null;
    if (plan) {
      try {
        steps = await plan();
      } catch (e) {
        if (ctl.signal.aborted) return false;
        setPhase("edit");
        setNote(message(e));
        return false;
      }
      if (ctl.signal.aborted) return false;
    }
    const out = await sendSteps(
      wallet,
      t,
      steps ?? [],
      {
        signal: ctl.signal,
        onStep: (label, n, of) => setStep({ label, n, of }),
        onSent: (url) => setLinks((xs) => [...xs, url]),
        onConfirmed: (hash, call) => {
          if (isFlowCall(call)) flows.current = [...flows.current, hash];
        },
      },
      steps ? undefined : (pending ?? undefined),
    );
    if (ctl.signal.aborted) return false;
    setStep(null);
    if (out.ok) {
      setPending(null);
      setPhase("done");
      return true;
    }
    setPending(out.pending);
    setNote(out.note);
    setPhase("edit");
    return false;
  }
  return { phase, setPhase, note, step, links, pending, send, flowTxs: () => flows.current };
}

/** The card's note: the step in flight, else what went wrong. */
function sendNote(s: ReturnType<typeof useSender>, error: string | null) {
  if (error) return { text: `The vault could not be read: ${error}` };
  if (s.step) {
    const of = s.step.of > 1 ? ` (${s.step.n} of ${s.step.of})` : "";
    return { text: `${s.step.label}${of}: confirm in MetaMask, then it waits for the chain…`, dim: true };
  }
  return s.note ? { text: s.note } : null;
}

function Links({ chain, links }: { chain: ChainKey; links: string[] }) {
  if (!links.length) return null;
  return (
    <>
      {links.map((url) => (
        <TxLink key={url} chain={chain} url={url} />
      ))}
    </>
  );
}

function TokenRow({
  symbol,
  value,
  decimals,
  price,
}: {
  symbol: PoolOption["token0"];
  value: number;
  decimals: number;
  price: number;
}) {
  return (
    <div className="rmrow">
      <TokenIcon symbol={symbol} size={22} />
      <span>{symbol}</span>
      <b className="num">{amount(value, decimals)}</b>
      <span className="num u">{usd(value * price)}</span>
    </div>
  );
}

function FeesRow({ label, fees }: { label: string; fees: number | null }) {
  return (
    <div className="rmrow">
      <span className="rmcheck">
        <Icon.check />
      </span>
      <span>{label}</span>
      <b className="num">{fees === null ? "—" : usd(fees)}</b>
      <span className="num u" />
    </div>
  );
}

const feeUsd = (fees: Amounts | null, price: number) => (fees ? depositValue(fees, price) : null);

/** The holdings of the vault, read when the card opens (the card's own copy, so it shows what it will act on). */
function useHoldings(t: LiquidityTarget, fallbackPrice: number) {
  const [h, setH] = useState<VaultHoldings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    readHoldings(t.deployment, t.vault, publicRead(t.deployment))
      .then((x) => !stop && setH(x))
      .catch((e: unknown) => !stop && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      stop = true;
    };
  }, [t.deployment, t.vault]);
  return { holdings: h, price: h?.price ?? fallbackPrice, error };
}

/** The withdraw preview for a share, read again (after a short pause) when the share changes. */
function usePreview(t: LiquidityTarget, holdings: VaultHoldings | null, shareBps: number) {
  const [preview, setPreview] = useState<{ bps: number; p: WithdrawPreview } | null>(null);
  useEffect(() => {
    if (!holdings) return;
    let stop = false;
    const timer = setTimeout(() => {
      void previewWithdraw(t.deployment, t.vault, t.owner, shareBps, holdings.amounts, publicRead(t.deployment)).then(
        (p) => !stop && setPreview({ bps: shareBps, p }),
      );
    }, 250);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [t.deployment, t.vault, t.owner, shareBps, holdings]);
  return preview?.bps === shareBps ? preview.p : null;
}

/**
 * The split a deposit follows and the price it is valued at: the vault's holdings, or, when it holds nothing (after a
 * 100% withdraw), its range at the pool's price, so the tokens go back into the range.
 */
function useSplit(t: LiquidityTarget, holdings: VaultHoldings | null, heldPrice: number, heldError: string | null) {
  const empty = holdings !== null && !(holdings.amounts[0] > 0) && !(holdings.amounts[1] > 0);
  const [pool, setPool] = useState<PoolRange | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!empty) return;
    let stop = false;
    readPoolRange(t.deployment, t.vault, publicRead(t.deployment))
      .then((r) => !stop && setPool(r))
      .catch((e: unknown) => !stop && setError(message(e)));
    return () => {
      stop = true;
    };
  }, [empty, t.deployment, t.vault]);
  if (!holdings) return { split: null, price: heldPrice, error: heldError };
  if (!empty) return { split: holdings.amounts, price: heldPrice, error: heldError };
  return { split: pool ? rangeSplit(pool) : null, price: pool?.price ?? heldPrice, error: heldError ?? error };
}

/* ── Remove liquidity ─────────────────────────────────────────────── */

export function RemoveCard({
  target: t,
  wallet,
  fallbackPrice,
  onDone,
}: {
  target: LiquidityTarget;
  wallet: WalletState;
  fallbackPrice: number;
  onDone(done: LiquidityDone): void;
}) {
  const s = useSender(wallet, t);
  const [percent, setPercent] = useState(50);
  const { holdings, price, error } = useHoldings(t, fallbackPrice);
  const bps = percentBps(percent);
  const preview = usePreview(t, holdings, bps);
  const shown = preview?.amounts ?? null;
  const fees = feeUsd(preview?.fees ?? null, price);
  const total = holdings ? depositValue(holdings.amounts, price) : null;
  const out = shown ? depositValue(shown, price) : null;
  const empty = holdings !== null && holdings.amounts[0] === 0 && holdings.amounts[1] === 0;
  const all = bps === BPS;

  async function remove() {
    if (!preview || !shown) return;
    const step = {
      label: all ? "Remove all liquidity" : `Remove ${percent}% of liquidity`,
      call: withdrawCall(t.vault, bps),
    };
    if (await s.send(s.pending ? null : async () => [step]))
      onDone({ op: "remove", amounts: shown, fees, shareBps: bps, value: out ?? 0, flowTxs: s.flowTxs() });
  }

  const open = s.phase === "edit" || s.phase === "sending";
  // A sent withdraw not yet seen on the chain: the share stays as sent until it is checked.
  const fixed = !open || s.phase === "sending" || s.pending !== null;
  return (
    <SignFrame
      card="remove"
      tone={open ? "wait" : s.phase === "done" ? "done" : "no"}
      chain={t.chain}
      title="Remove liquidity"
      badge={
        s.phase === "done" ? (
          <span className="pill mint">
            <Icon.check />
            Removed
          </span>
        ) : s.phase === "cancel" ? (
          <span className="pill grey">Cancelled</span>
        ) : null
      }
      current={t.range}
      note={sendNote(s, error)}
      links={s.links.length ? <Links chain={t.chain} links={s.links} /> : undefined}
      actions={
        open ? (
          <>
            <button
              type="button"
              className={`btn primary${s.phase === "sending" ? " pending" : ""}`}
              disabled={s.phase === "sending" || !preview || (empty && !s.pending)}
              onClick={() => void remove()}
            >
              <Icon.lock />
              {s.pending ? "Check again" : all ? "Remove all in MetaMask" : "Sign in MetaMask"}
            </button>
            <button
              type="button"
              className="btn ghost"
              style={{ marginLeft: "auto" }}
              disabled={s.phase === "sending"}
              onClick={() => s.setPhase("cancel")}
            >
              Cancel
            </button>
          </>
        ) : null
      }
    >
      <div className={open ? "" : "locked"}>
        <div className="rmtop">
          <span className="rmbig num">{percent}%</span>
          <div className="seg dim-when-locked">
            {[25, 50, 75, 100].map((p) => (
              <button
                key={p}
                type="button"
                className={percent === p ? "on" : ""}
                disabled={fixed}
                onClick={() => setPercent(p)}
              >
                {p === 100 ? "Max" : `${p}%`}
              </button>
            ))}
          </div>
        </div>
        <input
          type="range"
          className="slider dim-when-locked"
          aria-label="Share to remove"
          min={1}
          max={100}
          value={percent}
          disabled={fixed}
          style={{ "--p": `${percent}%` } as CSSProperties}
          onChange={(e) => setPercent(Number(e.target.value))}
        />
        {empty ? (
          <div className="note">The vault holds nothing to remove.</div>
        ) : (
          <div className="rmbody">
            <TokenRow symbol={t.pool.token0} value={shown?.[0] ?? 0} decimals={t.pool.amountDecimals} price={price} />
            <TokenRow symbol={t.pool.token1} value={shown?.[1] ?? 0} decimals={2} price={1} />
            <FeesRow label="Fees collected too" fees={fees} />
            <div className="kv">
              <span className="k">Position</span>
              <span className="v num">
                {total === null ? "—" : usd(total)} →{" "}
                <b>{total === null ? "—" : usd(Math.max(0, total * (1 - bps / BPS)))}</b>
              </span>
            </div>
          </div>
        )}
      </div>
    </SignFrame>
  );
}

/* ── Add liquidity ────────────────────────────────────────────────── */

export function AddCard({
  target: t,
  wallet,
  fallbackPrice,
  onDone,
}: {
  target: LiquidityTarget;
  wallet: WalletState;
  fallbackPrice: number;
  onDone(done: LiquidityDone): void;
}) {
  const s = useSender(wallet, t);
  const { holdings, price: heldPrice, error: holdingsError } = useHoldings(t, fallbackPrice);
  const { split, price, error } = useSplit(t, holdings, heldPrice, holdingsError);
  const [amounts, setAmounts] = useState<Amounts>([0, 0]);
  // Each box on its own: a box left with text that is not a number keeps the button off.
  const [valid, setValid] = useState<[boolean, boolean]>([true, true]);
  const [balances, setBalances] = useState<Amounts | null>(null);
  useEffect(() => {
    let stop = false;
    readTokenBalances(t.deployment, t.owner)
      .then((b) => !stop && setBalances(b))
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [t.deployment, t.owner]);

  const type = (index: 0 | 1, n: number) => {
    if (!split) return;
    setAmounts(pairedAmounts(index, n, split) ?? [0, 0]);
  };
  const value = depositValue(amounts, price);
  const over = balances !== null && exceedsBalance(amounts, balances);
  const ready = valid[0] && valid[1] && !over && value > 0 && split !== null;
  const unused = (i: 0 | 1) => split !== null && !(split[i] > 0);

  async function addLiquidity() {
    const plan = async () => {
      try {
        return await depositSteps(t.deployment, t.vault, t.owner, amounts, publicRead(t.deployment));
      } catch (e) {
        throw new Error(`The allowance could not be read: ${message(e)}`);
      }
    };
    if (await s.send(s.pending ? null : plan)) onDone({ op: "add", amounts, fees: null, value, flowTxs: s.flowTxs() });
  }

  const open = s.phase === "edit" || s.phase === "sending";
  // Sent but not yet seen on the chain: the amounts stay as sent until it is checked.
  const locked = !open || s.phase === "sending" || s.pending !== null;
  return (
    <SignFrame
      card="add"
      tone={open ? "wait" : s.phase === "done" ? "done" : "no"}
      chain={t.chain}
      title="Add liquidity"
      badge={
        s.phase === "done" ? (
          <span className="pill mint">
            <Icon.check />
            Added
          </span>
        ) : s.phase === "cancel" ? (
          <span className="pill grey">Cancelled</span>
        ) : null
      }
      current={t.range}
      note={sendNote(s, error) ?? (over ? { text: "That’s more than your wallet holds." } : null)}
      links={s.links.length ? <Links chain={t.chain} links={s.links} /> : undefined}
      actions={
        open ? (
          <>
            <button
              type="button"
              className={`btn primary${s.phase === "sending" ? " pending" : ""}`}
              disabled={s.phase === "sending" || (!ready && !s.pending)}
              onClick={() => void addLiquidity()}
            >
              <Icon.lock />
              {s.pending ? "Check again" : "Sign in MetaMask"}
            </button>
            <button
              type="button"
              className="btn ghost"
              style={{ marginLeft: "auto" }}
              disabled={s.phase === "sending"}
              onClick={() => s.setPhase("cancel")}
            >
              Cancel
            </button>
          </>
        ) : null
      }
    >
      <div className={`addbody${open ? "" : " locked"}`}>
        {([0, 1] as const).map((i) => (
          <AmountInput
            key={i}
            symbol={i === 0 ? t.pool.token0 : t.pool.token1}
            amount={amounts[i]}
            decimals={i === 0 ? t.pool.amountDecimals : 2}
            usdValue={i === 0 ? amounts[0] * price : amounts[1]}
            balance={balances?.[i] ?? null}
            locked={locked || unused(i)}
            {...(unused(i) ? { note: "Not needed while the price is outside the range" } : {})}
            onAmount={(n) => type(i, n)}
            onValid={(ok) => setValid((v) => (i === 0 ? [ok, v[1]] : [v[0], ok]))}
          />
        ))}
        <div className="kv">
          <span className="k">Total value</span>
          <span className="v num">{usd(value)}</span>
        </div>
      </div>
    </SignFrame>
  );
}

/* ── Close vault ──────────────────────────────────────────────────── */

export function CloseCard({
  target: t,
  wallet,
  fallbackPrice,
  logLink,
  onDone,
}: {
  target: LiquidityTarget;
  wallet: WalletState;
  fallbackPrice: number;
  /** Where the council log stays (the HCS topic). */
  logLink: ReactNode;
  onDone(done: LiquidityDone): void;
}) {
  const s = useSender(wallet, t);
  const { holdings, price, error } = useHoldings(t, fallbackPrice);
  const preview = usePreview(t, holdings, BPS);
  const empty = holdings !== null && holdings.amounts[0] === 0 && holdings.amounts[1] === 0;
  const shown = empty ? ([0, 0] as Amounts) : (preview?.amounts ?? null);
  const fees = empty ? 0 : feeUsd(preview?.fees ?? null, price);

  async function close() {
    if (!holdings || !shown) return;
    const done = () =>
      onDone({ op: "close", amounts: shown, fees, value: depositValue(shown, price), flowTxs: s.flowTxs() });
    // Read again: a retry after a half-done close sends only what is left.
    const plan = async () => {
      let now: VaultHoldings;
      try {
        now = await readHoldings(t.deployment, t.vault, publicRead(t.deployment));
      } catch (e) {
        throw new Error(`The vault could not be read: ${message(e)}`);
      }
      const steps: OwnerStep[] = [];
      if (now.amounts[0] > 0 || now.amounts[1] > 0)
        steps.push({ label: "Remove all liquidity", call: withdrawCall(t.vault, BPS) });
      if (BigInt(now.agent) !== 0n) steps.push({ label: "Revoke the agent", call: revokeAgentCall(t.vault) });
      return steps;
    };
    if (await s.send(s.pending ? null : plan)) done();
  }

  const open = s.phase === "edit" || s.phase === "sending";
  return (
    <SignFrame
      card="close"
      tone={open ? "wait" : s.phase === "done" ? "done" : "no"}
      chain={t.chain}
      title="Close vault"
      badge={
        s.phase === "done" ? (
          <span className="pill grey">
            <Icon.check />
            Closed
          </span>
        ) : s.phase === "cancel" ? (
          <span className="pill grey">Kept</span>
        ) : null
      }
      note={sendNote(s, error)}
      links={s.links.length ? <Links chain={t.chain} links={s.links} /> : undefined}
      actions={
        open ? (
          <>
            <button
              type="button"
              className={`btn primary danger${s.phase === "sending" ? " pending" : ""}`}
              disabled={s.phase === "sending" || !shown}
              onClick={() => void close()}
            >
              <Icon.lock />
              {s.pending ? "Check again" : "Close vault in MetaMask"}
            </button>
            <button
              type="button"
              className="btn ghost"
              style={{ marginLeft: "auto" }}
              disabled={s.phase === "sending"}
              onClick={() => s.setPhase("cancel")}
            >
              Keep vault
            </button>
          </>
        ) : null
      }
    >
      <div className="rmbody">
        <TokenRow symbol={t.pool.token0} value={shown?.[0] ?? 0} decimals={t.pool.amountDecimals} price={price} />
        <TokenRow symbol={t.pool.token1} value={shown?.[1] ?? 0} decimals={2} price={1} />
        <FeesRow label="Fees" fees={fees} />
        <div className="kv">
          <span className="k">Agent permission</span>
          <span className="v">{s.phase === "done" ? "Revoked" : "Revoke"}</span>
        </div>
        <div className="kv">
          <span className="k">Council log</span>
          <span className="v">{logLink}</span>
        </div>
      </div>
    </SignFrame>
  );
}
