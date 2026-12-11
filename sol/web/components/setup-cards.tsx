"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { DEMO_STAMP } from "../lib/demo.ts";
import { type Amounts, balanceFrom, depositValue, exceedsBalance, isAmount, token0Share } from "../lib/deposit.ts";
import type { ExistingVaults } from "../lib/existing-vaults.ts";
import { amount, amountInputText, balanceText, compactCount, compactUsd, fmt, pct, usd } from "../lib/format.ts";
import { endChoices, type Goal, LOSS_LIMITS, MOVE_STYLES } from "../lib/goal.ts";
import {
  type Ceilings,
  type Job,
  type JobSwitches,
  jobOn,
  jobsFor,
  TIERS,
  type Tier,
  tierAmount,
} from "../lib/jobs.ts";
import type { LstFigures } from "../lib/lst.ts";
import { feeBasis, type PoolId, type PoolOption, shortKey, type TokenSymbol } from "../lib/pools.ts";
import { amountsPerLiquidity, type PriceRange } from "../lib/range.ts";
import type { Authority, TokenCheckRow } from "../lib/token-check.ts";
import type { CreatedVault, SignStep } from "../lib/vault-client.ts";
import { balanceNote, type DepositBalances, shortTokens } from "../lib/wallet-balances.ts";
import { Avatar } from "./characters.tsx";
import { Icon } from "./icons.tsx";
import { CoinGeckoNote, SourceTag } from "./sources.tsx";
import { LstIcon, PairIcon, SolanaChip, SolanaLogo, TokenIcon } from "./tokens.tsx";

export function rangeLabel(range: PriceRange, pool: PoolOption): string {
  return `${fmt(range.lo, pool.priceDecimals)} – ${fmt(range.hi, pool.priceDecimals)}`;
}

const SmallShield = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
    <path
      d="M12 3l7.5 3v5.5c0 4.6-3.2 8-7.5 9.5-4.3-1.5-7.5-4.9-7.5-9.5V6z"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
    />
  </svg>
);

function Note({ children }: { children: ReactNode }) {
  return (
    <div className="note">
      <SmallShield />
      <span>{children}</span>
    </div>
  );
}

/* ── Pool ─────────────────────────────────────────────────────────── */

export function PoolCard({
  pools,
  selected,
  locked,
  vaults = {},
  onPick,
}: {
  pools: readonly PoolOption[];
  selected: PoolId | null;
  locked: boolean;
  /** The connected wallet's vaults on these pools (DES-1022); empty until read, or without a wallet. */
  vaults?: ExistingVaults;
  onPick(id: PoolId): void;
}) {
  return (
    <div className={`pools${locked ? " locked" : ""}`} data-card="pool">
      {pools.map((p) => {
        const vault = vaults[p.id];
        // One vault per wallet and pool, and none can be closed: a pool where this wallet's vault holds a position
        // can't start another, so its card sends the owner to that vault instead of being pickable. A pool picked
        // before the wallet was known keeps its selection, and the link works after the step is done too.
        if (vault?.open) {
          const on = selected === p.id;
          return (
            <div key={p.id} className={`choice pool taken${on ? " on" : ""}`} data-taken={vault.address}>
              <PoolAbout p={p} radio={on} />
              <div className="runs">
                <span className="chip taken">Your vault is here</span>
                <span>A wallet has one vault per pool, and yours here holds a position.</span>
                <a
                  className="link"
                  href={`/vaults/${vault.address}`}
                  aria-label={`Open your vault on ${p.token0} / ${p.token1}`}
                >
                  Open your vault →
                </a>
              </div>
            </div>
          );
        }
        return (
          <button
            key={p.id}
            type="button"
            className={`choice pool${selected === p.id ? " on" : ""}${p.devnetPool ? "" : " soon"}`}
            aria-pressed={selected === p.id}
            // A pair without a devnet pool can't hold a vault yet: shown, not pickable.
            disabled={locked || !p.devnetPool}
            onClick={() => onPick(p.id)}
          >
            <PoolAbout p={p} />
            {p.devnetPool ? (
              <div className="runs">
                <SourceTag source="devnet" />
                <span>
                  Runs on our devnet pool <span className="mono">{shortKey(p.devnetPool)}</span>
                </span>
                <span className="chip fee">{pct(p.fee, 2)}</span>
              </div>
            ) : (
              <div className="runs" data-soon>
                <span className="chip soon">Not on devnet yet</span>
                <span>Our devnet pool for this pair isn’t open, so a vault can’t start here yet.</span>
              </div>
            )}
            {vault ? (
              <div className="runs" data-empty={vault.address}>
                <span className="chip empty">Your empty vault</span>
                <span>
                  The deposit goes into your vault <span className="mono">{shortKey(vault.address)}</span>, which keeps
                  the limits it was made with.
                </span>
              </div>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** A pool card's pair, mainnet line and numbers: the same whether it can be picked or not (then without the radio). */
function PoolAbout({ p, radio = true }: { p: PoolOption; radio?: boolean }) {
  return (
    <>
      <div className="hd">
        <PairIcon token0={p.token0} token1={p.token1} size={36} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="nm">
            {p.token0} / {p.token1}
          </div>
          <div className="sub">
            <TokenIcon symbol="ORCA" size={13} />
            Orca Whirlpool
          </div>
        </div>
        {radio && <span className="radio" />}
      </div>
      <div className="srcline">
        <SourceTag source="mainnet-data" stamp={p.mainnet.stamp} />
        <span>
          {p.mainnet.pool ? (
            <>
              Mainnet Orca <span className="mono">{p.mainnet.pool}</span>
              {p.mainnet.poolFee !== null && ` · ${pct(p.mainnet.poolFee, 2)}`}
            </>
          ) : (
            "Mainnet pool"
          )}{" "}
          · {p.mainnet.tradesPerDay === null ? "—" : compactCount(p.mainnet.tradesPerDay)} trades a day
        </span>
      </div>
      <div className="stats">
        <div className="stat">
          <div className="l" title={feeBasis(p)}>
            Fee APR estimate
          </div>
          <div className="n" style={{ color: "var(--mint)" }}>
            {p.mainnet.feeAprEstimate === null ? "—" : pct(p.mainnet.feeAprEstimate, 1)}
          </div>
        </div>
        <div className="stat">
          <div className="l">Volume · 24h</div>
          <div className="n">{p.mainnet.volume24hUsd === null ? "—" : compactUsd(p.mainnet.volume24hUsd)}</div>
        </div>
        <div className="stat">
          <div className="l">TVL</div>
          <div className="n">{p.mainnet.tvlUsd === null ? "—" : compactUsd(p.mainnet.tvlUsd)}</div>
        </div>
      </div>
      <div className="feebasis">{feeBasis(p)} · estimate</div>
    </>
  );
}

/* ── Deposit ──────────────────────────────────────────────────────── */

const TOKEN_COLOR: Record<TokenSymbol, string> = {
  SOL: "#9945ff",
  JUP: "#7fb65a",
  JitoSOL: "#2fbf86",
  USDC: "#3e73c4",
};

export function DepositCard({
  pool,
  range,
  amounts,
  balances,
  balanceSource = "sample",
  locked,
  onChange,
  onContinue,
}: {
  pool: PoolOption;
  range: PriceRange;
  amounts: Amounts;
  /** Devnet balances: the connected wallet's (SOL less what creating the vault costs), or the pool's sample. */
  balances: Amounts;
  balanceSource?: DepositBalances["source"];
  locked: boolean;
  onChange(a: Amounts): void;
  onContinue(): void;
}) {
  const value = depositValue(amounts, pool.price);
  const [invalid, setInvalid] = useState<[boolean, boolean]>([false, false]);
  const share0 = token0Share(amounts, pool.price);
  const over = exceedsBalance(amounts, balances);
  const symbols = [pool.token0, pool.token1] as const;
  const decimals: [number, number] = [pool.amountDecimals, 2];
  // A range entirely above or below the price takes only one token; the other box can't hold an amount.
  const per = amountsPerLiquidity(pool.price, range);
  const unused: [boolean, boolean] = [per.x === 0, per.y === 0];

  return (
    <div className={`card cardpad${locked ? " locked" : ""}`} data-card="deposit">
      <div className="cardhd">
        <b style={{ fontSize: 14 }}>Deposit test tokens</b>
        <SourceTag source="devnet" />
        <span className="num" style={{ fontSize: 12, color: "var(--muted)" }}>
          {rangeLabel(range, pool)}
        </span>
        <span style={{ marginLeft: "auto" }}>
          <SolanaChip />
        </span>
      </div>
      {([0, 1] as const).map((i) => (
        <AmountInput
          key={i}
          symbol={symbols[i]}
          amount={amounts[i]}
          decimals={decimals[i]}
          usdValue={i === 0 ? amounts[0] * pool.price : amounts[1]}
          balance={balances[i]}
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
      <div className="acts end hide-when-locked">
        {over && (
          <span className="pill coral" data-testid="balance-blocked">
            Not enough balance
          </span>
        )}
        <span className="cgnote plain" data-testid="balance-source" data-source={balanceSource}>
          {balanceNote(balanceSource, shortTokens(amounts, balances, pool), pool.token0 === "SOL")}
        </span>
        {(invalid[0] || invalid[1]) && <span className="pill coral">Enter an amount like 0.25</span>}
        <button
          type="button"
          className="btn primary sm"
          disabled={over || value <= 0 || invalid[0] || invalid[1]}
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
  amount: value,
  decimals,
  usdValue,
  balance,
  locked,
  note,
  onAmount,
  onValid,
}: {
  symbol: TokenSymbol;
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
          value={draft ?? amountInputText(value, decimals)}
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
            Balance {balanceText(balance, symbol === "USDC" ? 2 : Math.min(decimals, 4))}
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

/** The max slippage the cards show: Auto at 0.5%. */
export const SLIPPAGE_PCT = 0.5;
const SLIPPAGE_CHOICES = ["Auto", "0.1%", "0.5%", "1%"] as const;

export function FeeRows({ locked = false }: { locked?: boolean }) {
  return (
    <>
      <div className="kv">
        <span className="k">Network fee</span>
        <span className="v num">~0.000005 SOL</span>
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
        Auto · {SLIPPAGE_PCT}% <Icon.chev />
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
            <input aria-label="Custom max slippage" placeholder={`${SLIPPAGE_PCT}`} readOnly disabled />
            <span>%</span>
          </span>
        </span>
      )}
    </span>
  );
}

/* ── Token check ──────────────────────────────────────────────────── */

function AuthorityCell({ a }: { a: Authority }) {
  return (
    <>
      <span className={a.state === "none" ? "ok" : a.state === "allowed" ? "warn" : "bad"}>
        {a.state === "none" && <Icon.check />}
        {a.label}
      </span>
      {a.note && <div className="s">{a.note}</div>}
    </>
  );
}

export function SafetyCard({
  rows,
  passed,
  locked,
  onContinue,
}: {
  rows: readonly TokenCheckRow[];
  passed: boolean;
  locked: boolean;
  onContinue(): void;
}) {
  return (
    <div className={`card cardpad safe${locked ? " locked" : ""}`} data-card="safety">
      <div className="cardhd">
        <code className="tool" title="Mint and freeze authority read from chain, checked against CoinGecko (GT score)">
          token_safety
        </code>
        <b style={{ fontSize: 14 }}>Token check</b>
        {rows[0] && <SourceTag source="mainnet-data" stamp={rows[0].stamp} />}
        <span className={`pill ${passed ? "mint" : "coral"}`} style={{ marginLeft: "auto" }}>
          {passed ? <Icon.check /> : <Icon.x />}
          {passed ? "Passed" : "Blocked"}
        </span>
      </div>
      <div className="tablew">
        <table>
          <thead>
            <tr>
              <th>Token</th>
              <th>Mint authority</th>
              <th>Freeze authority</th>
              <th>GT score · mainnet</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.symbol}>
                <td>
                  <span className="tokcell">
                    <TokenIcon symbol={r.symbol} size={20} />
                    <span>
                      <b>{r.symbol}</b>
                      <div className="s">{r.detail}</div>
                    </span>
                  </span>
                </td>
                <td>
                  <AuthorityCell a={r.mint} />
                </td>
                <td>
                  <AuthorityCell a={r.freeze} />
                </td>
                <td className="num">{r.gtScore === null ? "—" : `${r.gtScore} / 100`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Note>
        A token anyone can still mint or freeze could be printed away or locked inside the vault. We check again before
        every council.
      </Note>
      <div className="acts end hide-when-locked">
        <CoinGeckoNote />
        <button type="button" className="btn primary sm" disabled={!passed} onClick={onContinue}>
          Continue
        </button>
      </div>
    </div>
  );
}

/* ── Goal ─────────────────────────────────────────────────────────── */

function Seg({
  label,
  rows,
  on,
  locked,
  cls = "",
  onPick,
}: {
  label: string;
  rows: readonly (readonly [string, string])[];
  on: number;
  locked: boolean;
  cls?: string;
  onPick(i: number): void;
}) {
  return (
    <div className={`seg3 ${cls}`} role="radiogroup" aria-label={label}>
      {rows.map(([b, s], i) => (
        // biome-ignore lint/a11y/useSemanticElements: segmented control styled as buttons
        <button
          key={b}
          type="button"
          role="radio"
          aria-checked={i === on}
          className={i === on ? "on" : ""}
          disabled={locked}
          onClick={() => onPick(i)}
        >
          <b>{b}</b>
          {s}
        </button>
      ))}
    </div>
  );
}

export function GoalCard({
  pool,
  goal,
  locked,
  onChange,
  onContinue,
  onSkip,
}: {
  pool: PoolOption;
  goal: Goal;
  locked: boolean;
  onChange(g: Goal): void;
  onContinue(): void;
  onSkip(): void;
}) {
  return (
    <div className={`card pad${locked ? " locked" : ""}`} data-card="goal">
      <div className="hd2">
        Your goal<span className="r">Step 5 of 7</span>
      </div>
      <div className="q">
        How far may it trail just holding?<span>Holding = keeping the tokens you put in</span>
      </div>
      <Seg
        label="Loss limit"
        rows={LOSS_LIMITS}
        on={goal.loss}
        locked={locked}
        onPick={(i) => onChange({ ...goal, loss: i })}
      />
      <div className="q">How should it move?</div>
      <Seg
        label="Move style"
        rows={MOVE_STYLES}
        on={goal.move}
        locked={locked}
        cls="two"
        onPick={(i) => onChange({ ...goal, move: i })}
      />
      <div className="q">Which token do you want to end with?</div>
      <Seg
        label="End token"
        rows={endChoices(pool)}
        on={goal.end}
        locked={locked}
        onPick={(i) => onChange({ ...goal, end: i })}
      />
      <Note>A goal only makes the council more careful. What it may do alone still comes from each job’s tier.</Note>
      <div className="acts hide-when-locked">
        <button type="button" className="btn primary" onClick={onContinue}>
          Continue
        </button>
        <button type="button" className="btn ghost" onClick={onSkip}>
          Skip · no goal
        </button>
      </div>
    </div>
  );
}

/* ── Autonomy per job ─────────────────────────────────────────────── */

export function AutonomyCard({
  pool,
  value,
  ceilings,
  switches,
  lst,
  locked,
  onCeiling,
  onSwitch,
  onContinue,
}: {
  pool: PoolOption;
  /** The deposit's value: tier buttons show what each tier may move alone. */
  value: number;
  ceilings: Ceilings;
  switches: JobSwitches;
  /** JitoSOL yield and break-even for the LST row. */
  lst: LstFigures;
  locked: boolean;
  onCeiling(job: Job["key"], tier: Tier): void;
  onSwitch(job: keyof JobSwitches, on: boolean): void;
  onContinue(): void;
}) {
  return (
    <div className={`card pad${locked ? " locked" : ""}`} data-card="auto">
      <div className="hd2">
        How far each job may go alone<span className="r">Everyone starts at Tier 0</span>
      </div>
      {jobsFor(pool).map((j) => {
        const on = jobOn(j, switches);
        const sw = j.key === "hedge" || j.key === "lst" ? j.key : null;
        return (
          <div key={j.key} className={`job${on ? "" : " off"}${j.sub ? " sub" : ""}`} data-job={j.key}>
            <div className="jn">
              <b>
                {j.sub && <span style={{ color: "var(--dim)" }}>└</span>}
                {j.key === "lst" && <LstIcon size={16} />}
                {j.name}
              </b>
              <span>{j.what(pool, lst)}</span>
              {(sw || j.paper || j.key === "lst") && (
                <div className="tags">
                  {sw && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={`${j.short} on`}
                      className={`tog${on ? " on" : ""}`}
                      disabled={locked}
                      onClick={() => onSwitch(sw, !on)}
                    >
                      {on ? "On" : "Off"}
                      <i />
                    </button>
                  )}
                  {j.paper && <SourceTag source="paper" />}
                  {j.key === "lst" && (
                    <>
                      <SourceTag source="devnet" />
                      <SourceTag source="mainnet-data" {...(j.quotesMarket ? { stamp: lst.stamp } : {})} />
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="seg3 four" role="radiogroup" aria-label={`${j.short} ceiling`}>
              {TIERS.map((t) => (
                // biome-ignore lint/a11y/useSemanticElements: segmented control styled as buttons
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={ceilings[j.key] === t}
                  className={ceilings[j.key] === t ? "on" : ""}
                  disabled={locked || !on}
                  onClick={() => onCeiling(j.key, t)}
                >
                  <b>Tier {t}</b>
                  {t ? `up to ${tierAmount(j, t, value)} ${j.unit}` : "You sign every one"}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      <Note>
        Pick the <b style={{ color: "var(--text)" }}>ceiling</b> for each job. Each one climbs on its own results: 4 of
        its last 5 calls beat its baseline. The hedge only protects the LP and stays on paper.
      </Note>
      <div className="acts hide-when-locked">
        <button type="button" className="btn primary" onClick={onContinue}>
          Continue
        </button>
      </div>
    </div>
  );
}

/** What each job is scored against, and the one rule that drops a tier. */
export function RulesCard({ pool, switches }: { pool: PoolOption; switches: JobSwitches }) {
  return (
    <div className="rules">
      {jobsFor(pool)
        .filter((j) => jobOn(j, switches))
        .map((j) => (
          <span key={j.key} className="pill grey">
            {j.baseline}
          </span>
        ))}
      <span className="pill coral">↓ 1 tier if &gt;1% worse</span>
    </div>
  );
}

/* ── Sign ─────────────────────────────────────────────────────────── */

export function SignCard({
  pool,
  range,
  amounts,
  goalText,
  ceilingText,
  steps,
  done,
  busy,
  simulated,
  simReason,
  onSign,
}: {
  pool: PoolOption;
  range: PriceRange;
  amounts: Amounts;
  goalText: string;
  ceilingText: string;
  steps: readonly SignStep[];
  done: number;
  busy: boolean;
  simulated: boolean;
  /** Why nothing is sent (the program is missing on this cluster, or no agent key); shown on the Simulated pill. */
  simReason?: string | null;
  onSign(): void;
}) {
  return (
    <div className="card cardpad sum" data-card="sign">
      <div className="kv">
        <span className="k">Pool</span>
        <span className="v">
          <PairIcon token0={pool.token0} token1={pool.token1} size={18} />
          {pool.token0} / {pool.token1} · Orca {pct(pool.fee, 2)} <SourceTag source="devnet" />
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
        <span className="k">Goal</span>
        <span className="v">{goalText}</span>
      </div>
      <div className="kv">
        <span className="k">Autonomy ceilings</span>
        <span className="v">{ceilingText}</span>
      </div>
      <FeeRows locked={busy || done >= steps.length} />
      <div className="acts end" style={{ paddingTop: 12 }}>
        {simulated && (
          <span className="pill amber" title={simReason ?? SIM_REASON}>
            Simulated
          </span>
        )}
        {steps.map((s, i) => (
          <span key={s.kind} className={`stepc${i < done ? " done" : i === done ? " now" : ""}`}>
            {i < done ? <Icon.check /> : <b>{i + 1}</b>}
            {s.chip}
          </span>
        ))}
        <button type="button" className={`btn primary${busy ? " pending" : ""}`} onClick={onSign} disabled={busy}>
          {busy ? (
            <>
              <span className="spin" />
              Confirm in Phantom…
            </>
          ) : (
            <>
              <Icon.lock />
              {done ? "Continue in Phantom" : "Sign in Phantom"}
            </>
          )}
        </button>
      </div>
    </div>
  );
}

/** A link to Solana Explorer, or the same label unlinked while signing is simulated. */
function TxLabel({ href, children }: { href: string | null; children: ReactNode }) {
  const inner = (
    <>
      <SolanaLogo size={14} />
      {children}
      <Icon.ext />
    </>
  );
  return href ? (
    <a className="link" href={href} target="_blank" rel="noreferrer">
      {inner}
    </a>
  ) : (
    <span className="link" title="Simulated: nothing was sent">
      {inner}
    </span>
  );
}

export function LiveCard({
  pool,
  created,
  simulated,
  simReason,
  goal,
}: {
  pool: PoolOption;
  created: CreatedVault;
  simulated: boolean;
  simReason?: string | null;
  /** The goal the owner picked, being saved with the agent (DES-1000); absent when none was picked or nothing is sent. */
  goal?: { text: string; state: "waiting" | "saving" | "saved" | "failed"; onSave: () => void } | undefined;
}) {
  return (
    <div data-card="live">
      <div className="live">
        <span style={{ color: "var(--mint)", display: "flex" }}>
          <Icon.check />
        </span>
        <b>Vault is live</b>
        {simulated ? (
          <span className="pill amber srctag" title={simReason ?? SIM_REASON}>
            Simulated
          </span>
        ) : (
          <SourceTag source="devnet" />
        )}
        <span className="links">
          <TxLabel href={created.explorerUrl}>Solana Explorer · devnet tx</TxLabel>
          <TxLabel href={created.memo.explorer}>Memo log #{created.memo.seq}</TxLabel>
        </span>
        {created.address || pool.vaultPath ? (
          <a
            className="btn primary sm"
            style={{ marginLeft: "auto" }}
            href={created.address ? `/vaults/${created.address}` : (pool.vaultPath ?? "")}
          >
            Open vault
          </a>
        ) : (
          <button
            type="button"
            className="btn primary sm"
            style={{ marginLeft: "auto" }}
            disabled
            title="The vault screen comes next"
          >
            Open vault
          </button>
        )}
      </div>
      <div className="card" style={{ marginTop: 8, padding: "6px 16px" }}>
        <div className="kv">
          <span className="k">Vault program account</span>
          <span className="v num mono">{created.vaultAccount}</span>
        </div>
        <div className="kv">
          <span className="k">Position NFT</span>
          <span className="v num">
            <span>
              <span className="mono">{created.positionNft}</span> · held by the vault, not by us
            </span>
          </span>
        </div>
        <div className="kv">
          <span className="k" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Avatar agent="kit" size={22} />
            Agent key
          </span>
          <span className="v">fee payer only · can’t withdraw</span>
        </div>
        {goal && (
          <div className="kv" data-testid="goal-save" data-state={goal.state}>
            <span className="k">Goal</span>
            <span className="v" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span>{goal.text}</span>
              {goal.state === "waiting" && <span className="pill">Waiting for the agents to pick up your vault</span>}
              {goal.state === "saving" && <span className="pill">Sign the message in Phantom</span>}
              {goal.state === "saved" && <span className="pill mint">Saved with the agents</span>}
              {goal.state === "failed" && (
                <button type="button" className="btn sm" onClick={goal.onSave}>
                  Save goal
                </button>
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ── Phantom window ───────────────────────────────────────────────── */

/** Said when signing is simulated and no more exact reason is known (the demo vaults). */
export const SIM_REASON = "This window stands in for Phantom, so nothing is sent.";

/**
 * The confirmation Phantom shows for one step. When signing is simulated (the program isn't on this cluster, no agent
 * key is set, or a demo vault), this window stands in for Phantom's own and nothing is sent; it says why.
 */
export function PhantomConfirm({
  step,
  address,
  simulated,
  simReason,
  onAnswer,
}: {
  /** What to sign: the setup's steps, or a move or tier change in the vault. */
  step: Pick<SignStep, "title" | "rows">;
  address: string;
  simulated: boolean;
  simReason?: string | null;
  onAnswer(ok: boolean): void;
}) {
  return (
    <div className="mm-bg">
      <div className="mmw" role="dialog" aria-label={`Phantom: ${step.title}`}>
        <div className="mm-hd">
          <span className="mm-ic">
            <Icon.wallet />
          </span>
          <b>Phantom</b>
          <span className="chip" style={{ marginLeft: "auto" }}>
            <SolanaLogo size={14} />
            Solana Devnet
          </span>
        </div>
        <div className="mm-site">familiar.app · {address}</div>
        <div className="mm-title">{step.title}</div>
        {simulated && (
          <div className="mm-sim">
            <span className="pill amber">Simulated</span>
            {simReason ?? SIM_REASON}
          </div>
        )}
        <div className="mm-rows">
          {step.rows.map(([k, v]) => (
            <div key={k} className="kv">
              <span className="k">{k}</span>
              <span className="v num">{v}</span>
            </div>
          ))}
          <div className="kv">
            <span className="k">Network fee</span>
            <span className="v num">~0.000005 SOL</span>
          </div>
        </div>
        <div className="mm-acts">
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

/* ── Right column: the vault being made ───────────────────────────── */

export interface SetupProgress {
  /** The step now (1 pool … 7 sign); 0 before the pool card. */
  step: number;
  pool: PoolOption | null;
  rangeText: string | null;
  depositText: string | null;
  checkPassed: boolean | null;
  goalText: string | null;
  autonomyText: string | null;
  live: boolean;
}

export function NewVaultRight({ p }: { p: SetupProgress }) {
  const rows: [string, ReactNode][] = [
    [
      "Pool",
      p.pool && p.step > 1 ? (
        <span key="pool" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <PairIcon token0={p.pool.token0} token1={p.pool.token1} size={16} />
          {p.pool.token0} / {p.pool.token1}
        </span>
      ) : null,
    ],
    ["Price range", p.step > 2 ? p.rangeText : null],
    ["Deposit", p.step > 3 ? p.depositText : null],
    [
      "Token check",
      p.step > 4 && p.checkPassed ? (
        <span key="check" className="pill mint" style={{ height: 22 }}>
          <Icon.check />
          Passed
        </span>
      ) : null,
    ],
    ["Goal", p.step > 5 ? p.goalText : null],
    [
      "Autonomy",
      p.step > 6 ? (
        <span key="auto" style={{ fontSize: 12 }}>
          {p.autonomyText}
        </span>
      ) : null,
    ],
    [
      "Sign",
      p.live ? (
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
            <div key={label} className={`s${v ? " done" : p.step === i + 1 ? " now" : ""}`}>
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
      <div className="card council-card">
        {(
          [
            ["lumen", "Lumen", "Analyst", "CoinGecko pools, trades, perps"],
            ["nyx", "Nyx", "Risk", "Limits, token checks"],
            ["kit", "Kit", "Lead", "Decides, talks to you"],
          ] as const
        ).map(([k, name, role, what]) => (
          <div key={k} className="who-row">
            <Avatar agent={k} size={36} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                {name} <span style={{ fontWeight: 500, color: "var(--muted)", fontSize: 12 }}>{role}</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>{what}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="rtitle">WHERE NUMBERS COME FROM</div>
      <div className="card srcs">
        <span>
          <SourceTag source="devnet" />
          Sent on Solana devnet
        </span>
        <span>
          <SourceTag source="mainnet-data" />
          Mainnet data via CoinGecko
        </span>
        <span>
          <SourceTag source="paper" />
          Calculated only
        </span>
        <span>
          <SourceTag source="mainnet-data" stamp={DEMO_STAMP} />
          Sample until live data is wired in
        </span>
        <CoinGeckoNote />
      </div>
    </aside>
  );
}
