"use client";

import {
  type ChainKey,
  endTokenLabel,
  formatLoss,
  GOAL_WAKE_AT,
  type GoalStatus,
  type GoalSymbols,
  goalLoosens,
  type Hex,
  isDollarSymbol,
  sameGoal,
  type VaultGoal,
} from "@familiar/shared";
import { useEffect, useState } from "react";
import { applyGoal, type GoalApplied, type GoalView, goalRefusalText } from "../lib/goals.ts";
import { baseIsToken0, DEPLOYMENTS } from "../lib/onchain.ts";
import { clearOwnerSession, ownerSessionHeader } from "../lib/owner-session.ts";
import { WalletStep } from "../lib/owner-wallet.ts";
import type { PoolOption } from "../lib/pools.ts";
import type { WalletState } from "../lib/wallet.tsx";
import { Avatar } from "./characters.tsx";
import { Icon } from "./icons.tsx";
import "./goal.css";

/** What the goal step starts on: the design's default (−3%, Normal, Don't mind). */
export const DEFAULT_GOAL: VaultGoal = { lossLimit: 0.03, pace: "normal", endToken: "any" };

const LOSS: { value: VaultGoal["lossLimit"]; sub: string }[] = [
  { value: 0.01, sub: "Very careful" },
  { value: 0.03, sub: "Careful" },
  { value: 0.05, sub: "Relaxed" },
];
const PACE: { value: VaultGoal["pace"]; label: string; sub: string }[] = [
  { value: "normal", label: "Normal", sub: "Move when it pays" },
  { value: "calm", label: "Calm", sub: "Fewer, wider moves" },
];
/** Don't mind, then the token to stack, then the dollars to keep: the design's order on either chain. */
function endChoices(s: GoalSymbols): { value: VaultGoal["endToken"]; label: string; sub: string }[] {
  const sides = (["token0", "token1"] as const).map((t) => ({ t, symbol: s[t], dollar: isDollarSymbol(s[t]) }));
  sides.sort((a, b) => Number(a.dollar) - Number(b.dollar));
  return [
    { value: "any", label: "Don’t mind", sub: "Best result" },
    ...sides.map(({ t, symbol, dollar }) => ({
      value: t,
      label: dollar ? "Keep dollars" : endTokenLabel(symbol),
      sub: `End with more ${symbol}`,
    })),
  ];
}

/**
 * The goal's token0 and token1 symbols for a pool, in the pool's own order (`currency0` is the token whose address sorts
 * first): the server's `token0` is HBAR's partner USDC on Hedera, ETH on Unichain.
 */
export function goalSymbols(pool: PoolOption): GoalSymbols {
  const first = baseIsToken0(DEPLOYMENTS[pool.id]);
  return first ? { token0: pool.token0, token1: pool.token1 } : { token0: pool.token1, token1: pool.token0 };
}

/**
 * The three questions (design scenes 1 and 3). With `current` (Change goal), the vault's goal now is marked "Now" and a
 * choice that would loosen it is not offered this round.
 */
export function GoalPicker({
  value,
  onChange,
  symbols,
  current = null,
  locked = false,
}: {
  value: VaultGoal;
  onChange(goal: VaultGoal): void;
  symbols: GoalSymbols;
  current?: VaultGoal | null;
  locked?: boolean;
}) {
  const loosens = (next: VaultGoal) => current !== null && goalLoosens(current, next).length > 0;
  const seg = <K extends keyof VaultGoal>(key: K, v: VaultGoal[K], body: React.ReactNode) => {
    const next = { ...value, [key]: v };
    return (
      <button
        key={String(v)}
        type="button"
        className={`${value[key] === v ? "on" : ""}${current?.[key] === v ? " cur" : ""}`}
        aria-pressed={value[key] === v}
        disabled={locked || loosens(next)}
        onClick={() => onChange(next)}
      >
        {body}
      </button>
    );
  };
  return (
    <>
      <div className="goal-q">
        How far may it trail just holding?<span>Holding = keeping the tokens you put in</span>
      </div>
      <div className="goal-seg">
        {LOSS.map((l) =>
          seg(
            "lossLimit",
            l.value,
            <>
              <b className="num">{formatLoss(l.value)}</b>
              {l.sub}
            </>,
          ),
        )}
      </div>
      <div className="goal-q">How should it move?</div>
      <div className="goal-seg two">
        {PACE.map((p) =>
          seg(
            "pace",
            p.value,
            <>
              <b>{p.label}</b>
              {p.sub}
            </>,
          ),
        )}
      </div>
      <div className="goal-q">Which token do you want to end with?</div>
      <div className="goal-seg">
        {endChoices(symbols).map((e) =>
          seg(
            "endToken",
            e.value,
            <>
              <b>{e.label}</b>
              {e.sub}
            </>,
          ),
        )}
      </div>
    </>
  );
}

/** The goal step of the new-vault chat (design scene 1): the three questions, Continue or Skip. */
export function GoalStepCard({
  value,
  onChange,
  symbols,
  stepLabel,
  locked,
  onContinue,
  onSkip,
}: {
  value: VaultGoal;
  onChange(goal: VaultGoal): void;
  symbols: GoalSymbols;
  stepLabel: string;
  locked: boolean;
  onContinue(): void;
  onSkip(): void;
}) {
  return (
    <div className={`goal-card${locked ? " locked" : ""}`} data-card="goal">
      <div className="goal-hd">
        Your goal<span className="r">{stepLabel}</span>
      </div>
      <GoalPicker value={value} onChange={onChange} symbols={symbols} locked={locked} />
      <div className="goal-note">
        <Icon.shield />
        <span>A goal only makes the council more careful. What it may do alone still comes from your tier.</span>
      </div>
      {!locked && (
        <div className="goal-acts">
          <button type="button" className="btn primary" onClick={onContinue}>
            Continue
          </button>
          <button type="button" className="btn ghost" onClick={onSkip}>
            Skip · no goal
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Change goal (design scene 3): the goal now, and a tighter one applied at once with the owner's session. Loosening is
 * not offered this round, so those choices stay off.
 */
export function GoalSheet({
  chain,
  vault,
  owner,
  wallet,
  current,
  setOn,
  symbols,
  onClose,
  onApplied,
}: {
  chain: ChainKey;
  vault: Hex;
  owner: Hex;
  wallet: WalletState;
  current: VaultGoal | null;
  /** When the goal now was set (ISO), for the "Set Dec 4" pill. */
  setOn: string | null;
  symbols: GoalSymbols;
  onClose(): void;
  onApplied(set: GoalApplied): void;
}) {
  const [pick, setPick] = useState<VaultGoal>(current ?? DEFAULT_GOAL);
  const [state, setState] = useState<"idle" | "signing" | "sending">("idle");
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  const same = current !== null && sameGoal(current, pick);
  const busy = state !== "idle";

  async function apply() {
    setNote(null);
    setState("sending");
    let session: string;
    try {
      session = await ownerSessionHeader(wallet, chain, vault, owner, () => setState("signing"));
    } catch (e) {
      setState("idle");
      setNote(`Nothing was set. ${e instanceof WalletStep ? e.message : "MetaMask did not sign the session."}`);
      return;
    }
    setState("sending");
    const answer = await applyGoal(chain, vault, pick, session);
    setState("idle");
    if (!answer.ok) {
      if (answer.status === 401 || answer.status === 403) clearOwnerSession(chain, vault);
      setNote(goalRefusalText(answer));
      return;
    }
    onApplied(answer.value);
  }

  return (
    <div className="sheet-bg goal-bg">
      <div className="sheet goalsheet" role="dialog" aria-label="Change goal">
        <div className="hd">
          <Avatar agent="kit" size={36} />
          <span className="title">Change goal</span>
          <span className="pill grey num" style={{ marginLeft: "auto" }}>
            {setOn ? `Set ${shortDate(setOn)}` : "No goal yet"}
          </span>
        </div>
        <GoalPicker value={pick} onChange={setPick} symbols={symbols} current={current} locked={busy} />
        <div className="goal-note">
          <Icon.shield />
          <span>
            Tighter goals apply now, no transaction. A looser goal isn’t offered yet: it would let us take more risk.
          </span>
        </div>
        {state === "signing" && (
          <div className="goal-note" role="status">
            <span>Sign in with MetaMask first: one signature for this vault, good for 24 hours…</span>
          </div>
        )}
        {note && (
          <div className="goal-note bad" role="status">
            <span>{note}</span>
          </div>
        )}
        <div className="goal-acts" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn ghost sm" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className={`btn sm primary${busy ? " pending" : ""}`}
            disabled={busy || same}
            onClick={() => void apply()}
          >
            {same ? "No change" : state === "sending" ? "Applying…" : "Apply now"}
          </button>
        </div>
      </div>
    </div>
  );
}

const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const pct = (x: number, digits = 1) => `${(Math.round(x * 10 ** (digits + 2)) / 10 ** digits).toFixed(digits)}%`;

/** "−0.8%" behind holding, "+0.4%" ahead of it, "0.0%" when it rounds to neither (DES-877's neutral zero). */
function vsHoldText(vsHold: number): string {
  const r = Math.round(vsHold * 1000) / 10;
  if (r === 0) return "0.0%";
  return r < 0 ? `−${Math.abs(r).toFixed(1)}%` : `+${r.toFixed(1)}%`;
}

const tokens = (x: number) =>
  x >= 1000 ? Math.round(x).toLocaleString("en-US") : x.toLocaleString("en-US", { maximumFractionDigits: 4 });

/**
 * "vs. your goal" (design scene 4), at the top of the right panel: how far behind just holding the vault is against the
 * loss limit, with the 80% mark where the council holds, and the end token's progress since the goal was set.
 */
export function GoalStatusCard({
  view,
  symbols,
  onChange,
}: {
  view: GoalView;
  symbols: GoalSymbols;
  /** Opens Change goal; none on a watched vault. */
  onChange?: (() => void) | undefined;
}) {
  const { record, status, rules } = view;
  const title = (
    <div className="rtitle goal-rt">
      VS. YOUR GOAL
      {onChange && (
        <button type="button" onClick={onChange}>
          {record ? "Change goal" : "Set a goal"}
        </button>
      )}
    </div>
  );
  if (!record) {
    return (
      <>
        {title}
        <div className="goal-card" data-card="goal-status">
          <div className="goal-gl">
            <span>No goal yet. The council judges by the tier alone.</span>
          </div>
        </div>
      </>
    );
  }
  const limit = record.goal.lossLimit;
  const behind = status ? Math.max(0, -status.vsHold) : null;
  const warn = status !== null && status.state !== "ok";
  const left = behind === null ? null : Math.max(0, limit * GOAL_WAKE_AT - behind);
  const end = status?.endToken ?? null;
  const pace =
    rules.meetingGapMin >= 60 ? "Calm · at most hourly" : `Normal · at most every ${rules.meetingGapMin} min`;
  return (
    <>
      {title}
      <div className={`goal-card${warn ? " warn" : ""}`} data-card="goal-status">
        <div className="goal-gl">
          <span>Behind just holding</span>
          <span className="num">limit {formatLoss(limit)}</span>
        </div>
        {status ? (
          <>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
              <span className="goal-big num" style={{ color: warn ? "var(--coral)" : "var(--text)" }}>
                {vsHoldText(status.vsHold)}
              </span>
              <span className="num" style={{ fontSize: 13, color: "var(--muted)" }}>
                {status.state === "over"
                  ? "at the limit: every move waits for you"
                  : status.state === "near"
                    ? "past 80%: the council holds"
                    : `${pct(left ?? 0)} left before we hold`}
              </span>
            </div>
            <div className="goal-bar">
              <i
                style={{
                  width: `${Math.min(100, status.used * 100)}%`,
                  background: warn ? "var(--coral)" : "var(--amber)",
                }}
              />
              <span className="mk" style={{ left: `${GOAL_WAKE_AT * 100}%` }} />
            </div>
            <div className="goal-gl">
              <span>0%</span>
              <span>80% · council holds</span>
              <span>{formatLoss(limit)}</span>
            </div>
          </>
        ) : (
          <div className="goal-gl">
            <span>Measuring… the server checks every minute.</span>
          </div>
        )}
        {record.goal.endToken !== "any" && (
          <>
            <div className="goal-sep" />
            <div className="goal-gl">
              <span>{endTokenLabel(symbols[record.goal.endToken])}</span>
              {end && (
                <span
                  className="num"
                  style={{ color: end.change >= 0 ? "var(--mint)" : "var(--coral)", fontWeight: 700 }}
                >
                  {end.change >= 0 ? "+" : "−"}
                  {pct(Math.abs(end.change))} {symbols[end.token]}
                </span>
              )}
            </div>
            {end && (
              <div className="goal-gl" style={{ fontSize: 13, color: "var(--text)" }}>
                <span className="num">
                  {tokens(end.from)} → {tokens(end.to)} {symbols[end.token]}
                </span>
                <span className="num" style={{ color: "var(--muted)" }}>
                  since {shortDate(record.baseline.at)}
                </span>
              </div>
            )}
          </>
        )}
        <div className="goal-gl">
          <span>Moves</span>
          <span style={{ color: "var(--text)", fontWeight: 650 }}>{pace}</span>
        </div>
      </div>
    </>
  );
}

/**
 * The goal alert at the top of the thread (design scene 12): the loss reached 80% of the limit (the council holds and
 * offers a wider range to sign) or the limit (every move waits for the owner).
 */
export function GoalAlert({ status, limit }: { status: GoalStatus; limit: number }) {
  const behind = Math.max(0, -status.vsHold);
  const over = status.state === "over";
  return (
    <div className="goal-card alert" data-card="goal-alert" role="status">
      <div className="goal-hd">
        <span className="pill coral">
          <Icon.shield />
          Goal
        </span>
        {over ? `Loss reached your ${formatLoss(limit)} limit` : `Loss is at 80% of your ${formatLoss(limit)} limit`}
        <span className="r num">
          {new Date(status.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="goal-big num" style={{ color: "var(--coral)" }}>
          {vsHoldText(status.vsHold)}
        </span>
        <span style={{ fontSize: 13, color: "var(--muted)" }}>
          behind just holding · {pct(Math.max(0, limit - behind))} left
        </span>
      </div>
      <div className="goal-bar">
        <i style={{ width: `${Math.min(100, status.used * 100)}%`, background: "var(--coral)" }} />
      </div>
      <div className="goal-note">
        <Icon.eye />
        <span>
          {over
            ? "Every move stops until you say so. The council asks you first."
            : "The council holds and offers you a wider range to sign. Nothing moves without fitting your tier."}
        </span>
      </div>
    </div>
  );
}
