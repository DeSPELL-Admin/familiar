"use client";

import { CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { type Amounts, depositValue, exceedsBalance } from "../lib/deposit.ts";
import { amount, usd } from "../lib/format.ts";
import type { PoolDeployment } from "../lib/onchain.ts";
import {
  BPS,
  depositSteps,
  type OwnerStep,
  pairedAmounts,
  percentBps,
  previewWithdraw,
  publicRead,
  readHoldings,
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
}

type Phase = "edit" | "sending" | "done" | "cancel";

/** The owner's transactions one after another through MetaMask, each waited for on the chain. */
async function sendSteps(
  wallet: WalletState,
  t: LiquidityTarget,
  steps: OwnerStep[],
  onStep: (label: string, n: number) => void,
  onSent: (url: string) => void,
): Promise<string | null> {
  for (const [i, step] of steps.entries()) {
    onStep(step.label, i + 1);
    let hash: Hex;
    try {
      const account = await ownerOn(wallet, t.owner, t.chain, CHAINS[t.chain].chainId);
      hash = await sendCall(account, { to: step.call.to, data: step.call.data });
    } catch (e) {
      return e instanceof WalletStep ? e.message : e instanceof Error ? e.message : String(e);
    }
    onSent(explorerTxUrl(t.chain, hash));
    try {
      if (!(await receiptOk(hash, t.chain))) return `${step.label} reverted on chain; nothing after it was sent.`;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    // The next transaction is estimated by whichever node answers: wait until the chain's RPC shows this one.
    if (step.settled && i < steps.length - 1) await settle(step.settled);
  }
  return null;
}

/** Polls `check` until it holds or 30 seconds pass (then the next step goes anyway, and says so if it fails). */
async function settle(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

function usePhase() {
  const [phase, setPhase] = useState<Phase>("edit");
  const [note, setNote] = useState<string | null>(null);
  const [step, setStep] = useState<{ label: string; n: number; of: number } | null>(null);
  const [links, setLinks] = useState<string[]>([]);
  return { phase, setPhase, note, setNote, step, setStep, links, setLinks };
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
  const s = usePhase();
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
    s.setPhase("sending");
    s.setNote(null);
    const note = await sendSteps(
      wallet,
      t,
      [{ label: all ? "Remove all liquidity" : `Remove ${percent}% of liquidity`, call: withdrawCall(t.vault, bps) }],
      (label, n) => s.setStep({ label, n, of: 1 }),
      (url) => s.setLinks((xs) => [...xs, url]),
    );
    s.setStep(null);
    if (note) {
      s.setPhase("edit");
      s.setNote(note);
      return;
    }
    s.setPhase("done");
    onDone({ op: "remove", amounts: shown, fees, shareBps: bps, value: out ?? 0 });
  }

  const open = s.phase === "edit" || s.phase === "sending";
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
      note={
        error
          ? { text: `The vault could not be read: ${error}` }
          : s.step
            ? { text: `${s.step.label}: confirm in MetaMask, then it waits for the chain…`, dim: true }
            : s.note
              ? { text: s.note }
              : null
      }
      links={s.links.length ? <Links chain={t.chain} links={s.links} /> : undefined}
      actions={
        open ? (
          <>
            <button
              type="button"
              className={`btn primary${s.phase === "sending" ? " pending" : ""}`}
              disabled={s.phase === "sending" || !preview || empty}
              onClick={() => void remove()}
            >
              <Icon.lock />
              {all ? "Remove all in MetaMask" : "Sign in MetaMask"}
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
                disabled={!open || s.phase === "sending"}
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
          disabled={!open || s.phase === "sending"}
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
  const s = usePhase();
  const { holdings, price, error } = useHoldings(t, fallbackPrice);
  const [amounts, setAmounts] = useState<Amounts>([0, 0]);
  const [valid, setValid] = useState(true);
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
    if (!holdings) return;
    setAmounts(pairedAmounts(index, n, holdings.amounts) ?? [0, 0]);
  };
  const value = depositValue(amounts, price);
  const over = balances !== null && exceedsBalance(amounts, balances);
  const ready = valid && !over && value > 0 && holdings !== null;
  const unused = (i: 0 | 1) => holdings !== null && !(holdings.amounts[i] > 0);

  async function addLiquidity() {
    s.setPhase("sending");
    s.setNote(null);
    let steps: OwnerStep[];
    try {
      steps = await depositSteps(t.deployment, t.vault, t.owner, amounts, publicRead(t.deployment));
    } catch (e) {
      s.setPhase("edit");
      s.setNote(`The allowance could not be read: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const note = await sendSteps(
      wallet,
      t,
      steps,
      (label, n) => s.setStep({ label, n, of: steps.length }),
      (url) => s.setLinks((xs) => [...xs, url]),
    );
    s.setStep(null);
    if (note) {
      s.setPhase("edit");
      s.setNote(note);
      return;
    }
    s.setPhase("done");
    onDone({ op: "add", amounts, fees: null, value });
  }

  const open = s.phase === "edit" || s.phase === "sending";
  const locked = !open || s.phase === "sending";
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
      note={
        error
          ? { text: `The vault could not be read: ${error}` }
          : s.step
            ? {
                text: `${s.step.label} (${s.step.n} of ${s.step.of}): confirm in MetaMask, then it waits for the chain…`,
                dim: true,
              }
            : s.note
              ? { text: s.note }
              : over
                ? { text: "That’s more than your wallet holds." }
                : null
      }
      links={s.links.length ? <Links chain={t.chain} links={s.links} /> : undefined}
      actions={
        open ? (
          <>
            <button
              type="button"
              className={`btn primary${s.phase === "sending" ? " pending" : ""}`}
              disabled={s.phase === "sending" || !ready}
              onClick={() => void addLiquidity()}
            >
              <Icon.lock />
              Sign in MetaMask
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
            onValid={setValid}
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
  const s = usePhase();
  const { holdings, price, error } = useHoldings(t, fallbackPrice);
  const preview = usePreview(t, holdings, BPS);
  const empty = holdings !== null && holdings.amounts[0] === 0 && holdings.amounts[1] === 0;
  const shown = empty ? ([0, 0] as Amounts) : (preview?.amounts ?? null);
  const fees = empty ? 0 : feeUsd(preview?.fees ?? null, price);

  async function close() {
    if (!holdings || !shown) return;
    s.setPhase("sending");
    s.setNote(null);
    // Read again: a retry after a half-done close sends only what is left.
    let now: VaultHoldings;
    try {
      now = await readHoldings(t.deployment, t.vault, publicRead(t.deployment));
    } catch (e) {
      s.setPhase("edit");
      s.setNote(`The vault could not be read: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const steps: OwnerStep[] = [];
    if (now.amounts[0] > 0 || now.amounts[1] > 0)
      steps.push({ label: "Remove all liquidity", call: withdrawCall(t.vault, BPS) });
    if (BigInt(now.agent) !== 0n) steps.push({ label: "Revoke the agent", call: revokeAgentCall(t.vault) });
    const note = await sendSteps(
      wallet,
      t,
      steps,
      (label, n) => s.setStep({ label, n, of: steps.length }),
      (url) => s.setLinks((xs) => [...xs, url]),
    );
    s.setStep(null);
    if (note) {
      s.setPhase("edit");
      s.setNote(note);
      return;
    }
    s.setPhase("done");
    onDone({ op: "close", amounts: shown, fees, value: depositValue(shown, price) });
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
      note={
        error
          ? { text: `The vault could not be read: ${error}` }
          : s.step
            ? {
                text: `${s.step.label} (${s.step.n} of ${s.step.of}): confirm in MetaMask, then it waits for the chain…`,
                dim: true,
              }
            : s.note
              ? { text: s.note }
              : null
      }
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
              Close vault in MetaMask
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
