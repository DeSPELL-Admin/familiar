import type { ReactNode } from "react";
import type { MemoRef, SignalsView, Stamp, VaultView } from "../lib/api-types.ts";
import { fmt, pct, signedPct, usd } from "../lib/format.ts";
import type { MoveCheck } from "../lib/limits.ts";
import type { LstFigures } from "../lib/lst.ts";
import { type PoolOption, pairOf } from "../lib/pools.ts";
import type { VaultExtras } from "../lib/vault-demo.ts";
import { Icon } from "./icons.tsx";
import { SourceTag, Tool } from "./sources.tsx";
import { LstIcon, TokenIcon } from "./tokens.tsx";

/**
 * The cards the council drops into the meeting thread. Each draws its numbers from the agent API's shapes (or the demo
 * fixtures standing in for them) and tags them with where they came from.
 */

const DASH = "—";

/** Why the council met, next to the divider. */
export function Wake({ kind, text }: { kind: "price" | "out" | "chat" | "goal" | "plain"; text: string }) {
  return (
    <span className={`pill wake k-${kind}`}>
      <Icon.eye />
      {text}
    </span>
  );
}

/** A link to a Memo log entry; plain text while the memo is kept off-chain (the demo, or no RPC). */
export function MemoLink({ memo }: { memo: MemoRef }) {
  const label = `Memo log #${memo.seq}`;
  if (!memo.explorer)
    return (
      <span className="link off" title="Kept off-chain until the agent writes its Memo log on devnet">
        {label}
      </span>
    );
  if (memo.unconfirmed)
    return (
      <a className="link unconfirmed" href={memo.explorer} target="_blank" rel="noreferrer" title={UNCONFIRMED}>
        {label} · unconfirmed
        <Icon.ext />
      </a>
    );
  return (
    <a className="link" href={memo.explorer} target="_blank" rel="noreferrer">
      {label}
      <Icon.ext />
    </a>
  );
}

/** Tooltip for a Memo the agent sent but could not see confirmed: it may never have landed. */
export const UNCONFIRMED = "Sent, but the agent couldn’t confirm it on chain yet, so it may not be there.";

/** A Solana Explorer link; plain text while nothing was sent (signing is simulated until the program is deployed). */
export function ExplorerLink({ url, label = "Solana Explorer · devnet tx" }: { url: string | null; label?: string }) {
  if (!url)
    return (
      <span className="link off" title="Simulated: nothing was sent">
        {label}
      </span>
    );
  return (
    <a className="link" href={url} target="_blank" rel="noreferrer">
      {label}
      <Icon.ext />
    </a>
  );
}

export function Links({ children }: { children: ReactNode }) {
  return <div className="links">{children}</div>;
}

export function Mini({ children }: { children: ReactNode }) {
  return <div className="mini">{children}</div>;
}

function Kv({ k, children, color }: { k: ReactNode; children: ReactNode; color?: string }) {
  return (
    <div className="kv">
      <span className="k">{k}</span>
      <span className="v num" style={color ? { color } : undefined}>
        {children}
      </span>
    </div>
  );
}

function Time({ t }: { t: string }) {
  return <span className="num">{t}</span>;
}

/* ── Outside signals (CoinGecko derivatives and pool candles) ───────────── */

/** "+0.004% / h" */
export function fundingText(hourly: number): string {
  const p = Math.abs(hourly) * 100;
  // Quiet funding is a few ten-thousandths of a percent an hour: keep one significant digit instead of "0.000%".
  return `${hourly < 0 ? "−" : "+"}${p !== 0 && p < 0.001 ? p.toPrecision(1) : p.toFixed(3)}% / h`;
}

/** Funding over its average: the newer `fundingVsAverage` (with the hours it covers) when the agent sends it. */
export function fundingAverage(s: SignalsView): { ratio: number; label: string } | null {
  if (s.fundingVsAverage != null) {
    const h = s.fundingAverageHours ?? null;
    return { ratio: s.fundingVsAverage, label: h === null || h >= 168 ? "7-day avg" : `${Math.round(h)}h avg` };
  }
  return s.fundingVs7d === null ? null : { ratio: s.fundingVs7d, label: "7-day avg" };
}

/** Why a signal has no value yet, in sol/data's words ("needs an hour of samples: 35 min so far"). */
export function waitingText(s: SignalsView, kind: "open-interest" | "funding" | "volatility"): string | null {
  return s.signals?.find((x) => x.kind === kind)?.waiting ?? null;
}

export function OutsideCard({
  signals,
  view,
  pool,
  extras,
}: {
  signals: SignalsView;
  view: VaultView;
  /** The vault's pool: names the base token when the view has no pair, and sets the price's decimals. */
  pool?: PoolOption;
  extras: VaultExtras;
}) {
  const ref = view.reference.price;
  const gap = ref === null ? null : view.price / ref - 1;
  const oi = signals.openInterestChange1h;
  const f = signals.fundingHourly;
  const avg = fundingAverage(signals);
  const vol = extras.volatility;
  const volVsDay = signals.volatilityVsDay ?? null;
  const { base, quote } = pairOf(view, pool);
  // The pool's own price places (JUP 4, SOL 2) so a small gap still shows.
  const dp = pool?.priceDecimals ?? 2;
  const hot = (kind: "open-interest" | "funding" | "volatility") =>
    signals.signals?.find((x) => x.kind === kind)?.on === true;
  const empty = (kind: "open-interest" | "funding" | "volatility") => {
    const w = waitingText(signals, kind);
    return w ? (
      <span title={w} style={{ color: "var(--dim)", fontWeight: 400 }}>
        {`${DASH} · ${w.replace(/\.$/, "")}`}
      </span>
    ) : (
      DASH
    );
  };
  return (
    <div className="outside" data-card="outside">
      <div className="ttl">
        <Icon.eye />
        What Lumen saw outside the pool
        <span className="r">
          <SourceTag source="mainnet-data" stamp={signals} />
        </span>
      </div>
      <div className="sig">
        <span>{base} perp open interest</span>
        <span className={`v num${hot("open-interest") || (oi !== null && Math.abs(oi) >= 0.2) ? " hot" : ""}`}>
          {oi === null ? empty("open-interest") : `${signedPct(oi, Math.abs(oi) < 0.1 ? 1 : 0)} in 1h`}
        </span>
        <span className="src">CoinGecko derivatives · Hyperliquid, Drift, GMX Solana</span>
      </div>
      <div className="sig">
        <span>{base} perp funding</span>
        <span className={`v num${hot("funding") || (avg !== null && avg.ratio >= 2) ? " hot" : ""}`}>
          {f === null ? empty("funding") : fundingText(f)}
          {f !== null && avg !== null && ` · ${fmt(avg.ratio, 1)}× ${avg.label}`}
          {f !== null && avg === null && waitingText(signals, "funding") && (
            <span style={{ color: "var(--dim)", fontWeight: 400 }}> · average not ready</span>
          )}
        </span>
        <span className="src">
          CoinGecko derivatives · open-interest weighted
          {f !== null && avg === null && waitingText(signals, "funding") ? ` · ${waitingText(signals, "funding")}` : ""}
        </span>
      </div>
      <div className="sig">
        <span>Pool vs. reference</span>
        <span className="v num">{gap === null ? DASH : signedPct(gap, 1)}</span>
        <span className="src">
          Our devnet pool {fmt(view.price, dp)} vs. CoinGecko {base}/USD {ref === null ? DASH : fmt(ref, dp)}
        </span>
      </div>
      <div className="sig">
        <span>Volatility · 1m candles</span>
        <span className={`v num${hot("volatility") ? " hot" : ""}`}>
          {vol
            ? `${pct(vol.hourly, 2)} / h · day ${pct(vol.day, 2)}`
            : volVsDay !== null
              ? `last hour ${fmt(volVsDay, 1)}× the day's`
              : empty("volatility")}
        </span>
        <span className="src">
          CoinGecko pool OHLCV · mainnet Orca {base}/{quote}
        </span>
      </div>
      <div className="note">
        <Icon.shield />
        <span>Outside signals can wake us and make us more careful. They never raise what we may move.</span>
      </div>
    </div>
  );
}

/* ── Token check (token_safety) ─────────────────────────────────── */

export function TokenCheckCard({ stamp }: { stamp: Stamp }) {
  return (
    <div className="card excard">
      <div className="hd">
        <span className="pill mint">
          <Icon.check />
          Token check passed
        </span>
        <Tool name="token_safety" />
        <span className="r">
          <SourceTag source="mainnet-data" stamp={stamp} />
        </span>
      </div>
      <div>
        <Kv
          k={
            <span className="tokk">
              <TokenIcon symbol="SOL" size={16} />
              SOL
            </span>
          }
        >
          Native · no mint or freeze authority
        </Kv>
        <Kv
          k={
            <span className="tokk">
              <TokenIcon symbol="USDC" size={16} />
              USDC · EPjF…Dt1v
            </span>
          }
        >
          Freeze authority: Circle · on allowlist · GT score 96
        </Kv>
        <Kv k="Devnet test USDC">Mirrors mainnet USDC · our mint, used only on devnet</Kv>
      </div>
    </div>
  );
}

export function TokenBlockedCard({ memo }: { memo: MemoRef }) {
  return (
    <div className="card excard fail">
      <div className="hd">
        <span className="pill coral">
          <Icon.x />
          Blocked · token check
        </span>
        <Tool name="token_safety" />
        <span className="r">
          <Time t="14:00:12" />
        </span>
      </div>
      <div>
        <Kv k="Quoted as">“USDC” · 0.4% better price</Kv>
        <Kv k="Mint">
          <span className="mono">Es9v…h7Qx</span> <span className="dim">≠ USDC EPjF…Dt1v</span>
        </Kv>
        <Kv k="Freeze authority" color="var(--coral)">
          Unknown wallet 4hQx…m2Rp · can freeze
        </Kv>
        <Kv k="Mint authority" color="var(--coral)">
          Live · supply can grow
        </Kv>
        <Kv k="GT score" color="var(--coral)">
          11 / 100
        </Kv>
        <Kv k="What happens">Nothing alone until you look</Kv>
      </div>
      <Links>
        <MemoLink memo={memo} />
      </Links>
    </div>
  );
}

/* ── Reference price guard (reference_price) ────────────────────────────── */

export function GuardCard({
  pool,
  reference,
  limit,
  memo,
}: {
  pool: number;
  reference: number | null;
  /** Largest gap the program accepts alone (fraction: 0.02 = 2%). */
  limit: number;
  memo: MemoRef;
}) {
  const gap = reference === null ? null : Math.abs(pool / reference - 1);
  const bad = gap === null || gap > limit;
  return (
    <div className={`card excard${bad ? " fail" : ""}`} data-card="guard">
      <div className="hd">
        <span className={`pill ${bad ? "coral" : "mint"}`}>
          {bad ? <Icon.x /> : <Icon.check />}
          {bad ? "Blocked · price check" : "Price check passed"}
        </span>
        <Tool name="reference_price" />
      </div>
      <div>
        <Kv k="Pool price">{fmt(pool)}</Kv>
        <Kv k="Reference · CoinGecko">{reference === null ? DASH : fmt(reference)}</Kv>
        <Kv k="Gap" color={bad ? "var(--coral)" : "var(--mint)"}>
          {gap === null ? DASH : pct(gap, 1)} <span className="dim">· limit {pct(limit, 0)}</span>
        </Kv>
        <Kv k="What happens">{bad ? "No move alone until they agree again" : "Council can act"}</Kv>
      </div>
      <Links>
        <MemoLink memo={memo} />
      </Links>
    </div>
  );
}

/* ── Candidate scores (move_economics) ──────────────────────────────────── */

export interface ScoreRow {
  name: string;
  range: string;
  fee: number;
  lvr: number;
  cost: number;
  hold?: boolean;
}

/** Score = expected fees − expected LVR − cost of moving. Move when (best − hold) is over the bar. */
export function scoreOf(r: ScoreRow): number {
  return r.fee - r.lvr - r.cost;
}

export function bestRow(rows: readonly ScoreRow[]): ScoreRow | undefined {
  return rows.reduce<ScoreRow | undefined>((a, r) => (!a || scoreOf(r) > scoreOf(a) ? r : a), undefined);
}

const money = (n: number) => `${n < 0 ? "−" : ""}$${fmt(Math.abs(n), 2)}`;

export function ScoreCard({
  rows,
  bar,
  hours = 24,
  stamp,
}: {
  rows: readonly ScoreRow[];
  bar: number;
  hours?: number;
  stamp: Stamp;
}) {
  const hold = rows.find((r) => r.hold);
  const best = bestRow(rows);
  const gap = best && hold ? scoreOf(best) - scoreOf(hold) : 0;
  const move = !!best && !best.hold && gap > bar;
  return (
    <div className="card score" data-card="score">
      <div className="hd">
        <Tool name="move_economics" />
        <b>Candidates · next {hours}h of pool time</b>
        <SourceTag source="mainnet-data" stamp={stamp} />
        <span className={`pill ${move ? "mint" : "grey"}`} style={{ marginLeft: "auto" }}>
          {move ? "Move" : "Hold"}
        </span>
      </div>
      <div className="tablew">
        <table>
          <thead>
            <tr>
              <th />
              <th>Range</th>
              <th>Fees</th>
              <th>LVR</th>
              <th>Cost</th>
              <th>Score</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name} className={r === best ? "best" : ""}>
                <td>{r.name}</td>
                <td className="num">{r.range}</td>
                <td className="num">{money(r.fee)}</td>
                <td className="num">−{money(r.lvr)}</td>
                <td className="num">{r.cost ? `−${money(r.cost)}` : DASH}</td>
                <td className="num">
                  <b>{money(scoreOf(r))}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="foot">
        <span>
          Best − hold <b className="num">{money(gap)}</b>
        </span>
        <span>
          Bar <b className="num">{money(bar)}</b>{" "}
          <span style={{ color: "var(--dim)" }}>= max(cost × 2, 0.1% of value)</span>
        </span>
        <span>Fees and LVR from 30 days of mainnet Orca price history</span>
      </div>
    </div>
  );
}

/* ── LP hedge (hedge_paper) ──────────────────────────────────────────────── */

/** When the paper hedge re-sizes on its own (SPEC: hedge triggers ① to ⑤), for a pool whose base token is `base`. */
export const hedgeTriggers = (base: string): readonly [string, string, string][] => [
  ["①", "Right after an LP range move", `the LP’s ${base} changes in one step, so the short follows`],
  ["②", "Drift over 10% of target", `price moving inside the range changes the LP’s ${base}`],
  ["③", "Price leaves the range", `below: LP is all ${base}, short goes to the cap · above: all USDC, short closes`],
  ["④", "Funding costs shorts over 0.05% a day", "short cut to half; protection isn’t worth that price"],
  ["⑤", "Risk signal (open interest, volatility)", "target may rise to the Tier cap, never above it"],
];

export function TriggerList({ base = "SOL" }: { base?: string }) {
  return (
    <div className="trig">
      {hedgeTriggers(base).map(([n, a, b]) => (
        <div key={n}>
          <b>{n}</b>
          <span>
            <b>{a}</b> · {b}
          </span>
        </div>
      ))}
    </div>
  );
}

/** "shorts earn ~$0.12 a day" for a short of `sol` at `price` and `hourly` funding (positive: longs pay shorts). */
export function fundingPerDay(sol: number, price: number, hourly: number): string {
  const daily = sol * price * hourly * 24;
  return `shorts ${daily >= 0 ? "earn" : "pay"} ~${usd(Math.abs(daily))} a day`;
}

export interface HedgeCardProps {
  title: string;
  time: string;
  why: string;
  delta: [number, number];
  short: [number, number];
  /** After the short: "target 25% of delta · Hedge Tier 1 allows 25%". */
  note: string;
  /** Hourly funding the short faces (null: no venue reported). */
  fundingHourly: number | null;
  price: number;
  swing: number | null;
  shadow?: boolean;
  memo: MemoRef;
  stamp: Stamp;
}

export function HedgeCard(p: HedgeCardProps) {
  const bad = p.fundingHourly !== null && p.fundingHourly < 0;
  return (
    <div className="card excard" data-card="hedge">
      <div className="hd">
        <span className="pill amber">Paper · not executed</span>
        {p.title}
        <Tool name="hedge_paper" />
        <span className="r">
          <Time t={p.time} />
        </span>
      </div>
      <div>
        <Kv k="Why now">{p.why}</Kv>
        <Kv k="LP delta · SOL in the LP">
          {p.delta[0] === p.delta[1] ? fmt(p.delta[1]) : `${fmt(p.delta[0])} → ${fmt(p.delta[1])}`} SOL
        </Kv>
        <Kv k={p.shadow ? "Shadow short" : "Paper short"}>
          {fmt(p.short[0])} → <b>{fmt(p.short[1])} SOL</b> <span className="dim">· {p.note}</span>
        </Kv>
        <Kv k="Funding" {...(bad ? { color: "var(--coral)" } : {})}>
          {p.fundingHourly === null
            ? DASH
            : `${fundingText(p.fundingHourly)} · ${fundingPerDay(Math.max(p.short[0], p.short[1]), p.price, p.fundingHourly)}`}
        </Kv>
        <Kv k="Swing cut · last 24h" color="var(--mint)">
          {p.swing === null ? DASH : `${signedPct(p.swing)} vs. unhedged LP`}
        </Kv>
      </div>
      <div className="srcline">
        <SourceTag source="paper" />
        <SourceTag source="mainnet-data" stamp={p.stamp} />
        Protects the LP range only, not the JitoSOL. A hedge removes price direction, not LVR. Price and funding from
        CoinGecko; nothing is sent to a perp venue.
      </div>
      <Links>
        <MemoLink memo={p.memo} />
      </Links>
    </div>
  );
}

/* ── Idle SOL → JitoSOL (lst_economics, stake_pool) ─────────────────────── */

export interface LstCardProps {
  figures: LstFigures;
  peg: { market: number; pool: number } | null;
  /** SOL staked and the JitoSOL it bought. */
  staked: [number, number];
  /** The SOL price, for the dollar line. */
  price: number;
  tier: number;
  /** What the LST tier allows alone, in USD. */
  tierLimitUsd: number;
  memo: MemoRef;
  /** Largest discount to the pool rate before staking stops (fraction). */
  depegLimit: number;
}

export function LstCard(p: LstCardProps) {
  const f = p.figures;
  const valueUsd = p.staked[0] * p.price;
  const perDay = (valueUsd * f.apy) / 365;
  const days = Math.round(f.breakEvenDays);
  const peg = p.peg ? p.peg.market / p.peg.pool - 1 : null;
  return (
    <div className="card excard" data-card="lst">
      <div className="hd">
        <span className="pill mint">
          <Icon.check />
          Done alone
        </span>
        <LstIcon size={18} />
        Idle SOL → JitoSOL
        <Tool name="lst_economics" />
        <span className="r">
          {/* Demo numbers get one "Demo" tag, not one per source. */}
          <SourceTag source="devnet" stamp={f.stamp} />
          {f.stamp.provider !== "demo" && <SourceTag source="mainnet-data" stamp={f.stamp} />}
        </span>
      </div>
      <div className="apy2">
        <div>
          <small>
            <TokenIcon symbol="SOL" size={18} />
            Left as SOL
          </small>
          <b>0%</b>
          <span>idle in the vault</span>
        </div>
        <div className="on">
          <small>
            <TokenIcon symbol="JitoSOL" size={18} />
            As JitoSOL · 30-day ratio
          </small>
          <b>{pct(f.apy, 1)}</b>
          <span>a year · about {usd(perDay, 3)} a day</span>
        </div>
      </div>
      <div>
        <Kv k="Staked">
          <TokenIcon symbol="SOL" size={14} />
          {fmt(p.staked[0], 4)} SOL → <TokenIcon symbol="JitoSOL" size={14} />
          {fmt(p.staked[1], 4)} JitoSOL
        </Kv>
        <Kv k="Exit cost · instant unstake">
          {pct(f.exitFee, 1)} · pays off after {days} day{days === 1 ? "" : "s"} idle
        </Kv>
        <Kv k="Peg · market vs. pool rate" color={peg !== null && peg < -p.depegLimit ? "var(--coral)" : "var(--mint)"}>
          {p.peg && peg !== null ? `${fmt(p.peg.market, 4)} vs. ${fmt(p.peg.pool, 4)} · ${signedPct(peg, 2)}` : DASH}
        </Kv>
        <Kv k={`LST Tier ${p.tier}`}>
          alone up to {usd(p.tierLimitUsd, 0)} · this is {usd(valueUsd, 0)}
        </Kv>
      </div>
      <div className="srcline">
        <SourceTag source="mainnet-data" stamp={f.stamp} />
        Yield and peg from CoinGecko mainnet JitoSOL.
        <SourceTag source="devnet" stamp={f.stamp} />
        Deposited into our devnet stake pool.
      </div>
      <Links>
        <ExplorerLink url={null} />
        <MemoLink memo={p.memo} />
      </Links>
    </div>
  );
}

export function LstDepegCard({
  peg,
  limit,
  memo,
  stamp,
}: {
  peg: { market: number; pool: number };
  limit: number;
  memo: MemoRef;
  stamp: Stamp;
}) {
  const gap = peg.market / peg.pool - 1;
  return (
    <div className="card excard fail" data-card="lst-depeg">
      <div className="hd">
        <span className="pill coral">Held · depeg watch</span>
        <LstIcon size={18} />
        Idle SOL → JitoSOL
        <Tool name="lst_economics" />
        <span className="r">
          <SourceTag source="mainnet-data" stamp={stamp} />
        </span>
      </div>
      <div className="apy2">
        <div>
          <small>
            <TokenIcon symbol="SOL" size={18} />
            Left as SOL
          </small>
          <b>0%</b>
          <span>safe, earns nothing</span>
        </div>
        <div className="bad">
          <small>
            <TokenIcon symbol="JitoSOL" size={18} />
            As JitoSOL
          </small>
          <b>{signedPct(gap, 1)}</b>
          <span>market below pool rate · limit −{pct(limit, 1)}</span>
        </div>
      </div>
      <div>
        <Kv k="Stake pool rate">1 JitoSOL = {fmt(peg.pool, 4)} SOL</Kv>
        <Kv k="Market · CoinGecko" color="var(--coral)">
          {fmt(peg.market, 4)} SOL · {signedPct(gap, 1)}
        </Kv>
        <Kv k="Our limit">−{pct(limit, 1)}</Kv>
        <Kv k="What happens">No new staking. Exit only if you say so</Kv>
      </div>
      <Links>
        <MemoLink memo={memo} />
      </Links>
    </div>
  );
}

/* ── Stale reference and failed move ────────────────────────────────────── */

export function StaleCard({
  reference,
  ageSec,
  limitSec,
  proposed,
  state,
  onSign,
  onWait,
  memo,
}: {
  reference: number | null;
  ageSec: number | null;
  limitSec: number;
  proposed: string;
  state: "ask" | "signed" | "waiting";
  onSign(el: HTMLButtonElement): void;
  onWait(): void;
  memo: MemoRef;
}) {
  return (
    <div className="card excard" data-card="stale">
      <div className="hd">
        <span className={`pill ${state === "signed" ? "mint" : state === "waiting" ? "grey" : "amber"}`}>
          {state === "signed"
            ? "Signed · done"
            : state === "waiting"
              ? "Waiting for a fresh price"
              : "Needs your signature"}
        </span>
        Move range
        <Tool name="reference_price" />
      </div>
      <div>
        <Kv k="Reference · CoinGecko SOL/USD" color="var(--amber)">
          {reference === null ? DASH : fmt(reference)} · {ageSec === null ? DASH : `${Math.round(ageSec / 60)} min old`}
        </Kv>
        <Kv k="Freshness limit">{Math.round(limitSec / 60)} min</Kv>
        <Kv k="Proposed">{proposed}</Kv>
        <Kv k="Alone, it would be rejected">
          <span className="mono" style={{ color: "var(--coral)" }}>
            familiar_vault · StaleReference
          </span>
        </Kv>
      </div>
      {state === "ask" ? (
        <div className="acts">
          <button type="button" className="btn primary" onClick={(e) => onSign(e.currentTarget)}>
            <Icon.lock />
            Sign in Phantom
          </button>
          <button type="button" className="btn ghost" style={{ marginLeft: "auto" }} onClick={onWait}>
            Wait for fresh price
          </button>
        </div>
      ) : (
        <Links>
          {state === "signed" && <ExplorerLink url={null} />}
          <MemoLink memo={memo} />
        </Links>
      )}
    </div>
  );
}

export function FailCard({ range, memo }: { range: string; memo: MemoRef }) {
  return (
    <div className="card excard fail" data-card="fail">
      <div className="hd">
        <span className="pill coral">
          <Icon.x />
          Rejected by vault program
        </span>
        Move range
        <span className="r">
          <Time t="13:05:12" />
        </span>
      </div>
      <div>
        <Kv k="Tried">143.40 – 156.30</Kv>
        <Kv k="Program error">
          <span className="mono" style={{ color: "var(--coral)" }}>
            familiar_vault · CooldownActive
          </span>
        </Kv>
        <Kv k="Why">Last move 13:00:41 · LP Tier 2 waits 15 min, until 13:15:41</Kv>
        <Kv k="Your funds" color="var(--mint)">
          <Icon.check />
          Unchanged · still {range}
        </Kv>
        <Kv k="Network fee spent">0.000005 SOL</Kv>
      </div>
      <Links>
        <ExplorerLink url={null} label="Solana Explorer · failed tx" />
        <MemoLink memo={memo} />
      </Links>
    </div>
  );
}

/* ── Tier limits under a range card ─────────────────────────────────────── */

function Meter({ value, max, color, over }: { value: number; max: number; color: string; over?: boolean }) {
  const w = max > 0 ? Math.min(100, (value / max) * 100) : value > 0 ? 100 : 0;
  return (
    <div className="meter">
      <i style={{ width: `${w}%`, background: over ? "var(--coral)" : color }} />
    </div>
  );
}

export function LimitRows({
  check,
  waitLabel,
  wait,
  waitShare,
}: {
  check: MoveCheck;
  waitLabel: string;
  wait: string;
  /** How much of the wait has passed (1 = passed). */
  waitShare: number;
}) {
  const overSize = check.size > check.sizeMax + 1e-9;
  const overShift = check.shift > check.shiftMax + 1e-9;
  return (
    <div className="rlims" data-testid="tier-limits">
      <div>
        <div className="l">
          Swap to rebalance
          <b className={overSize ? "over" : ""}>
            {usd(check.size, 0)} / {usd(check.sizeMax, 0)}
          </b>
        </div>
        <Meter value={check.size} max={check.sizeMax} color="var(--ember)" over={overSize} />
      </div>
      <div>
        <div className="l">
          Shift
          <b className={overShift ? "over" : ""}>
            {check.shift.toFixed(1)}× / {check.shiftMax}×
          </b>
        </div>
        <Meter value={check.shift} max={check.shiftMax} color="var(--ember)" over={overShift} />
      </div>
      <div>
        <div className="l">
          {waitLabel}
          <b>{wait}</b>
        </div>
        <Meter value={waitShare} max={1} color="var(--lilac)" />
      </div>
    </div>
  );
}
