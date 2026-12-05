"use client";

import { CHAINS } from "@familiar/shared";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { type Amounts, balanceFrom, depositValue, exceedsBalance, isAmount, token0Share } from "../lib/deposit.ts";
import { amount, amountInputText, compactUsd, fmt, pct, usd } from "../lib/format.ts";
import { type AutonomyPreset, type PoolOption, PRESETS, type PresetId, presetById } from "../lib/pools.ts";
import { amountsPerLiquidity, type PriceRange } from "../lib/range.ts";
import type { CreatedVault, SignStep } from "../lib/vault-client.ts";
import { shortAddress } from "../lib/wallet.tsx";
import { AGENTS, type AgentKey, Avatar } from "./characters.tsx";
import { Icon, Pips } from "./icons.tsx";
import { ChainChip, ChainLogo, PairIcon, TokenIcon } from "./tokens.tsx";

export function rangeLabel(range: PriceRange, pool: PoolOption): string {
  return `${fmt(range.lo, pool.priceDecimals)} – ${fmt(range.hi, pool.priceDecimals)}`;
}

/* ── Pool ─────────────────────────────────────────────────────────── */

export function PoolCard({
  pools,
  selected,
  locked,
  onPick,
}: {
  pools: readonly PoolOption[];
  selected: PoolOption["id"] | null;
  locked: boolean;
  onPick(id: PoolOption["id"]): void;
}) {
  return (
    <div className={`pools${locked ? " locked" : ""}`} data-card="pool">
      {pools.map((p) => (
        <button
          key={p.id}
          type="button"
          className={`choice pool${selected === p.id ? " on" : ""}`}
          aria-pressed={selected === p.id}
          disabled={locked}
          onClick={() => onPick(p.id)}
        >
          <div className="hd">
            <PairIcon token0={p.token0} token1={p.token1} chain={p.chain} size={36} />
            <div style={{ flex: 1 }}>
              <div className="nm">
                {p.token0} / {p.token1}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--muted)" }}>
                <ChainLogo chain={p.chain} size={13} />
                {CHAINS[p.chain].name} · {pct(p.fee, 2)}
              </div>
            </div>
            <span className="radio" />
          </div>
          <div className="stats">
            <div className="stat">
              <div className="l">Fee APR · 7d</div>
              <div className="n" style={{ color: "var(--mint)" }}>
                {pct(p.feeApr7d, 1)}
              </div>
            </div>
            <div className="stat">
              <div className="l">Volume · 24h</div>
              <div className="n">{compactUsd(p.volume24hUsd)}</div>
            </div>
            <div className="stat">
              <div className="l">TVL</div>
              <div className="n">{compactUsd(p.tvlUsd)}</div>
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}

/* ── Deposit ──────────────────────────────────────────────────────── */

const TOKEN_COLOR: Record<string, string> = { ETH: "#627eea", HBAR: "#8a8f9c", USDC: "#3e73c4" };

export function DepositCard({
  pool,
  range,
  amounts,
  balances,
  balanceNote,
  mintable,
  sampleBalances,
  locked,
  onChange,
  onContinue,
}: {
  pool: PoolOption;
  range: PriceRange;
  amounts: Amounts;
  /** The wallet's balances of the two tokens on the pool's chain; null while they are unknown (see balanceNote). */
  balances: Amounts | null;
  /** Why there are no balances yet: reading, no wallet connected, or the chain couldn't be read. */
  balanceNote: string | null;
  /** Test tokens anyone can mint: a deposit above the balance mints the rest when signing instead of being blocked. */
  mintable: boolean;
  sampleBalances: boolean;
  locked: boolean;
  onChange(a: Amounts): void;
  onContinue(): void;
}) {
  const value = depositValue(amounts, pool.price);
  const [invalid, setInvalid] = useState<[boolean, boolean]>([false, false]);
  const share0 = token0Share(amounts, pool.price);
  const over = balances !== null && exceedsBalance(amounts, balances);
  const blocked = over && !mintable;
  const symbols = [pool.token0, pool.token1] as const;
  const short =
    balances === null ? [] : ([0, 1] as const).filter((i) => amounts[i] > balances[i] + 1e-12).map((i) => symbols[i]);
  const decimals: [number, number] = [pool.amountDecimals, 2];
  // A range entirely above or below the price takes only one token; the other box can't hold an amount.
  const per = amountsPerLiquidity(pool.price, range);
  const unused: [boolean, boolean] = [per.x === 0, per.y === 0];

  return (
    <div className={`card cardpad${locked ? " locked" : ""}`} data-card="deposit">
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <b style={{ fontSize: 14 }}>Deposit tokens</b>
        <span className="num" style={{ fontSize: 12, color: "var(--muted)" }}>
          {rangeLabel(range, pool)}
        </span>
        <span style={{ marginLeft: "auto" }}>
          <ChainChip chain={pool.chain} />
        </span>
      </div>
      {([0, 1] as const).map((i) => (
        <AmountInput
          key={i}
          symbol={symbols[i]}
          amount={amounts[i]}
          decimals={decimals[i]}
          usdValue={i === 0 ? amounts[0] * pool.price : amounts[1]}
          balance={balances?.[i] ?? null}
          locked={locked || unused[i]}
          onValid={(ok) => setInvalid((v) => (i === 0 ? [!ok, v[1]] : [v[0], !ok]))}
          {...(unused[i] ? { note: `Not needed: the range is ${i === 0 ? "below" : "above"} the price` } : {})}
          onAmount={(n) => onChange(balanceFrom(i, n, pool.price, range))}
        />
      ))}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="split-bar">
          <i style={{ width: `${share0 * 100}%`, background: TOKEN_COLOR[pool.token0] }} />
          <i style={{ flex: 1, background: TOKEN_COLOR[pool.token1], opacity: 0.6 }} />
        </div>
        <div
          className="num"
          style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--muted)" }}
        >
          <span>
            {pool.token0} {pct(share0)}
          </span>
          <span>
            {pool.token1} {pct(1 - share0)}
          </span>
        </div>
      </div>
      <div className="kv" style={{ borderTop: "1px solid var(--line)" }}>
        <span className="k">Total value</span>
        <span className="v num" style={{ fontSize: 16 }}>
          {usd(value)}
        </span>
      </div>
      <FeeRows locked={locked} />
      <div
        className="hide-when-locked"
        style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 10, alignItems: "center" }}
      >
        {sampleBalances && <span className="note">Sample balances: the Familiar server isn’t connected</span>}
        {balances === null && balanceNote && (
          <span className="note" data-testid="balance-note">
            {balanceNote}
          </span>
        )}
        {over && mintable && (
          <span className="note" data-testid="balance-short">
            More {short.join(" and ")} than you hold: the test tokens you lack are minted when you sign
          </span>
        )}
        {balances === null && mintable && (
          <span className="note">Test tokens: any amount you lack is minted when you sign</span>
        )}
        {blocked && (
          <span className="pill coral" data-testid="balance-blocked">
            Not enough {short.join(" or ")}
          </span>
        )}
        {(invalid[0] || invalid[1]) && <span className="pill coral">Enter an amount like 0.25</span>}
        <button
          type="button"
          className="btn primary sm"
          disabled={blocked || value <= 0 || invalid[0] || invalid[1]}
          onClick={onContinue}
        >
          Continue
        </button>
      </div>
    </div>
  );
}

export function AmountInput({
  symbol,
  amount,
  decimals,
  usdValue,
  balance,
  locked,
  note,
  onAmount,
  onValid,
}: {
  symbol: PoolOption["token0"];
  amount: number;
  decimals: number;
  usdValue: number;
  balance: number | null;
  locked: boolean;
  note?: string;
  onAmount(n: number): void;
  onValid(ok: boolean): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const bad = draft !== null && !isAmount(draft);
  return (
    <div className="tokin">
      <div className="r1">
        <input
          aria-label={`${symbol} amount`}
          inputMode="decimal"
          readOnly={locked}
          aria-invalid={bad}
          className={bad ? "bad" : undefined}
          value={draft ?? amountInputText(amount, decimals)}
          onChange={(e) => {
            const t = e.target.value;
            setDraft(t);
            const ok = isAmount(t);
            onValid(ok);
            if (ok) onAmount(Number(t));
          }}
          // Keep a bad entry on screen (with the error) instead of quietly putting the old amount back.
          onBlur={() => {
            if (!bad) setDraft(null);
          }}
        />
        <span className="tk">
          <TokenIcon symbol={symbol} size={26} />
          {symbol}
        </span>
      </div>
      <div className="r2">
        <span className="num">{note ?? usd(usdValue)}</span>
        {balance !== null && (
          <span className="num bal">
            Balance {fmt(balance, symbol === "USDC" ? 0 : Math.min(decimals, 4))}
            <button
              type="button"
              className="max dim-when-locked"
              disabled={locked}
              onClick={() => {
                setDraft(null);
                onValid(true);
                onAmount(balance);
              }}
            >
              MAX
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** The max slippage the card shows: Auto at 0.5%. */
const SLIPPAGE_SHOWN = { auto: true, pct: 0.5 } as const;
const SLIPPAGE_CHOICES = ["Auto", "0.1%", "0.5%", "1%"] as const;

export function FeeRows({ locked = false }: { locked?: boolean }) {
  return (
    <>
      <div className="kv">
        <span className="k">Network fee</span>
        <span className="v num">~$0.04</span>
      </div>
      <div className="kv">
        <span className="k">Max slippage</span>
        <SlippageButton locked={locked} />
      </div>
    </>
  );
}

/** The max slippage button and its small window, which shows the value in use (Auto). */
function SlippageButton({ locked }: { locked: boolean }) {
  const [open, setOpen] = useState(false);
  /** Opens above the button when the room below it (over the fixed composer) is too small. */
  const [up, setUp] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const r = box.current?.getBoundingClientRect();
    setUp(r ? window.innerHeight - r.bottom < 260 && r.top > 160 : false);
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const label = `${SLIPPAGE_SHOWN.auto ? "Auto · " : ""}${SLIPPAGE_SHOWN.pct}%`;
  return (
    <span className="slipw" ref={box}>
      <button
        type="button"
        className="slipbtn num"
        aria-expanded={open && !locked}
        aria-haspopup="dialog"
        disabled={locked}
        onClick={() => setOpen((o) => !o)}
      >
        {label} <Icon.chev />
      </button>
      {open && !locked && (
        <span className={`slippop${up ? " up" : ""}`} role="dialog" aria-label="Max slippage">
          <span className="seg">
            {SLIPPAGE_CHOICES.map((c) => (
              <button key={c} type="button" className={c === "Auto" ? "on" : ""} aria-pressed={c === "Auto"} disabled>
                {c}
              </button>
            ))}
          </span>
          <span className="slipin">
            <input aria-label="Custom max slippage" placeholder={`${SLIPPAGE_SHOWN.pct}`} readOnly disabled />
            <span>%</span>
          </span>
        </span>
      )}
    </span>
  );
}

/* ── Autonomy preset ──────────────────────────────────────────────── */

const PRESET_ICON: Record<PresetId, () => ReactNode> = {
  0: Icon.eye,
  1: Icon.shield,
  2: Icon.moon,
  3: Icon.flame,
};

export function PresetCard({
  value,
  selected,
  locked,
  onPick,
}: {
  value: number;
  selected: PresetId;
  locked: boolean;
  onPick(id: PresetId): void;
}) {
  return (
    <div className={`auto${locked ? " locked" : ""}`} data-card="preset">
      {PRESETS.map((t) => {
        const Ic = PRESET_ICON[t.id];
        return (
          <button
            key={t.id}
            type="button"
            className={`choice${selected === t.id ? " on" : ""}`}
            aria-pressed={selected === t.id}
            disabled={locked}
            onClick={() => onPick(t.id)}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span className="ic">
                <Ic />
              </span>
              <span className="radio" />
            </div>
            <div className="nm">{t.name}</div>
            <div>
              <div className="big">{usd(value * t.share, 0)}</div>
              <div className="sub">max per move without you</div>
            </div>
            <div className="rows">
              <span>
                Range shift<b>{t.maxShift === null ? "—" : `${t.maxShift}×`}</b>
              </span>
              <span>
                Wait between<b>{t.cooldownMin === null ? "—" : `${t.cooldownMin} min`}</b>
              </span>
              <span>
                Top tier<b>{t.id}</b>
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/** Tier 0 → the chosen cap, and what moves the council up or down. */
export function LadderCard({ value, cap }: { value: number; cap: PresetId }) {
  const rungs = PRESETS.slice(0, cap + 1);
  const columns = rungs.map((_, i) => (i ? "64px 1fr" : "1fr")).join(" ");
  return (
    <div className="card cardpad">
      <div className="ladder" style={{ gridTemplateColumns: columns }}>
        {rungs.map((t: AutonomyPreset, i) => (
          <LadderRung key={t.id} t={t} i={i} cap={cap} value={value} />
        ))}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <span className="pill coral">↓ 1 tier if &gt;1% worse than holding</span>
        <span className="pill lilac">Change it yourself anytime</span>
      </div>
    </div>
  );
}

function LadderRung({ t, i, cap, value }: { t: AutonomyPreset; i: number; cap: PresetId; value: number }) {
  return (
    <>
      {i > 0 && (
        <div className="arrow-up">
          4 of 5
          <br />
          beat hold →
        </div>
      )}
      <div className={`rung${i === cap ? " cap" : ""}`}>
        <div className="t">
          <Pips n={i} cap={i === 0 ? 3 : cap} />
          Tier {i}
          {i === 0 ? " · start" : i === cap ? " · top" : ""}
        </div>
        <div className="v">{usd(value * t.share, 0)}</div>
        <div className="s">{i ? "alone per move" : "you sign every move"}</div>
      </div>
    </>
  );
}

/* ── Sign ─────────────────────────────────────────────────────────── */

export function SignCard({
  pool,
  range,
  amounts,
  preset,
  steps,
  done,
  busy,
  simulated,
  network,
  onSign,
}: {
  pool: PoolOption;
  range: PriceRange;
  amounts: Amounts;
  preset: PresetId;
  steps: SignStep[];
  done: number;
  busy: string | null;
  simulated: boolean;
  /** MetaMask is on another network: this button (add the chain, or switch to it) stands in for the sign button. */
  network?: { label: string; onPress(): void } | null;
  onSign(): void;
}) {
  return (
    <div className="card cardpad sum" data-card="sign">
      <div className="kv">
        <span className="k">Pool</span>
        <span className="v">
          <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={18} />
          {pool.token0} / {pool.token1} · {pct(pool.fee, 2)}
        </span>
      </div>
      <div className="kv">
        <span className="k">Range</span>
        <span className="v num">{rangeLabel(range, pool)}</span>
      </div>
      <div className="kv">
        <span className="k">Deposit</span>
        <span className="v num">
          <TokenIcon symbol={pool.token0} size={16} />
          {amount(amounts[0], pool.amountDecimals)}
          <TokenIcon symbol={pool.token1} size={16} />
          {amount(amounts[1], 2)} · {usd(depositValue(amounts, pool.price))}
        </span>
      </div>
      <div className="kv">
        <span className="k">Autonomy</span>
        <span className="v">{presetById(preset).name} · starts at Tier 0</span>
      </div>
      <FeeRows locked={busy !== null || (steps.length > 0 && done >= steps.length)} />
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          alignItems: "center",
          gap: 8,
          paddingTop: 12,
        }}
      >
        {simulated && (
          <span className="pill amber" title="The Familiar server isn’t connected, so no transaction is sent.">
            Simulated
          </span>
        )}
        {steps.map((s, i) => (
          <span key={`${s.kind}-${s.token ?? ""}`} className={`stepc${i < done ? " done" : i === done ? " now" : ""}`}>
            {i < done ? <Icon.check /> : <b>{i + 1}</b>}
            {s.label}
          </span>
        ))}
        <button
          type="button"
          className={`btn primary${busy ? " pending" : ""}`}
          onClick={network && !busy ? network.onPress : onSign}
          disabled={!!busy}
          data-testid={network && !busy ? "network-button" : undefined}
        >
          {busy ? (
            <>
              <span className="spin" />
              {busy}
            </>
          ) : network ? (
            <>
              <ChainLogo chain={pool.chain} size={16} />
              {network.label}
            </>
          ) : (
            <>
              <Icon.lock />
              {done ? "Continue in MetaMask" : "Sign in MetaMask"}
            </>
          )}
        </button>
      </div>
    </div>
  );
}

function explorerTx(chain: PoolOption["chain"], hash: string): string {
  return `${CHAINS[chain].explorerUrl}/tx/${hash}`;
}

function TxLink({
  chain,
  label,
  hash,
  simulated,
}: {
  chain: PoolOption["chain"];
  label: string;
  hash: string;
  simulated: boolean;
}) {
  const body = (
    <>
      <ChainLogo chain={chain} size={14} />
      {label}
      <Icon.ext />
    </>
  );
  if (simulated) {
    return (
      <span className="link" title={`Simulated: ${hash}`}>
        {body}
      </span>
    );
  }
  return (
    <a className="link" href={explorerTx(chain, hash)} target="_blank" rel="noreferrer">
      {body}
    </a>
  );
}

export function LiveCard({
  pool,
  created,
  simulated,
  onOpen,
}: {
  pool: PoolOption;
  created: CreatedVault;
  simulated: boolean;
  onOpen(): void;
}) {
  const explorer = pool.chain === "unichain-sepolia" ? "Uniscan" : "HashScan";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-card="live">
      <div className="live">
        <span style={{ color: "var(--mint)", display: "flex" }}>
          <Icon.check />
        </span>
        <b>Vault is live</b>
        <span style={{ display: "flex", gap: 14, marginLeft: 12 }}>
          <TxLink chain={pool.chain} label={explorer} hash={created.depositTx} simulated={simulated} />
        </span>
        {simulated && <span className="pill amber">Simulated</span>}
        <button type="button" className="btn primary sm" style={{ marginLeft: "auto" }} onClick={onOpen}>
          Open vault
        </button>
      </div>
      <div className="mini">
        <Avatar agent="kit" size={24} />
        <span>
          Your agent{" "}
          <b className="mono" style={{ color: "var(--text)" }}>
            {shortAddress(created.agent.address)}
          </b>{" "}
          {created.agent.agentId !== null ? (
            <>is registered as ERC-8004 #{created.agent.agentId}</>
          ) : (
            <span title={created.agent.registrationError}>
              isn’t registered in ERC-8004 yet
              {created.agent.registrationError ? `: ${created.agent.registrationError}` : ""}
            </span>
          )}
        </span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 12 }}>
          {created.agent.registrations.map((r) => (
            <TxLink
              key={r.chain}
              chain={r.chain}
              label={r.chain === "unichain-sepolia" ? "Unichain" : "Hedera"}
              hash={r.txHash}
              simulated={simulated}
            />
          ))}
        </span>
      </div>
    </div>
  );
}

/* ── Right column ─────────────────────────────────────────────────── */

export function NewVaultSummary({
  pool,
  step,
  range,
  value,
  goal = null,
  preset,
  live,
}: {
  pool: PoolOption | null;
  /** 1 pool · 2 range · 3 deposit · 4 goal · 5 autonomy · 6 sign · 7 live */
  step: number;
  range: PriceRange | null;
  value: number | null;
  /** The goal's chips once past the goal step ([] when skipped), null before. */
  goal?: string[] | null;
  preset: PresetId | null;
  live: boolean;
}) {
  const rows: [string, ReactNode][] = [
    [
      "Pool",
      pool && step > 1 ? (
        <Fragment key="pool">
          <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={16} />
          {pool.token0} / {pool.token1}
        </Fragment>
      ) : null,
    ],
    ["Price range", pool && range && step > 2 ? rangeLabel(range, pool) : null],
    ["Deposit", value !== null && step > 3 ? usd(value) : null],
    [
      "Goal",
      goal === null || step <= 4
        ? null
        : goal.length === 0
          ? "None"
          : goal.map((c) => c.replace(" vs. holding", "")).join(" · "),
    ],
    [
      "Autonomy",
      preset !== null && step > 5 ? (
        <Fragment key="preset">
          <Pips n={preset} cap={preset} />
          {presetById(preset).name}
        </Fragment>
      ) : null,
    ],
    [
      "Sign",
      live ? (
        <span key="live" className="pill mint">
          Live
        </span>
      ) : null,
    ],
  ];
  return (
    <aside className="right">
      <div className="rtitle">NEW VAULT</div>
      <div className="card" style={{ padding: "4px 16px" }}>
        <div className="steps-r">
          {rows.map(([label, v], i) => (
            <div key={label} className={`s${v ? " done" : step === i + 1 ? " now" : ""}`}>
              <span className="n">{v ? <Icon.check /> : i + 1}</span>
              <div>
                <div className="l">{label}</div>
                <div className="v num">{v ?? <span style={{ color: "var(--dim)", fontWeight: 500 }}>—</span>}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="rtitle">YOUR COUNCIL</div>
      <div className="card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
        {(["lumen", "nyx", "kit"] as AgentKey[]).map((k) => (
          <div key={k} style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <Avatar agent={k} size={36} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>{AGENTS[k].name}</div>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>{AGENTS[k].role}</div>
            </div>
            <span className="num" style={{ marginLeft: "auto", fontSize: 12, color: "var(--dim)" }}>
              every 1h
            </span>
          </div>
        ))}
      </div>
    </aside>
  );
}

/* ── Wallet confirmation for simulated steps ──────────────────────── */

export function SimulatedConfirm({
  step,
  chain,
  onAnswer,
}: {
  step: SignStep;
  chain: PoolOption["chain"];
  onAnswer(ok: boolean): void;
}) {
  return (
    <div className="sheet-bg">
      <div className="sheet" role="dialog" aria-label={step.label}>
        <div className="hd">
          <span className="pill amber">Simulated</span>
          <span style={{ marginLeft: "auto" }}>
            <ChainChip chain={chain} />
          </span>
        </div>
        <div className="title">{step.label}</div>
        <div className="note">
          The vault contracts are not deployed yet, so nothing is sent. MetaMask asks here once they are.
        </div>
        <div className="rows">
          {step.rows.map(([k, v]) => (
            <div key={k} className="kv">
              <span className="k">{k}</span>
              <span className="v num">{v}</span>
            </div>
          ))}
        </div>
        <div className="acts">
          <button type="button" className="btn" onClick={() => onAnswer(false)}>
            Reject
          </button>
          <button type="button" className="btn primary" onClick={() => onAnswer(true)}>
            Confirm
          </button>
        </div>
      </div>
    </div>
  );
}
