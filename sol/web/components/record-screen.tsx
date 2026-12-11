"use client";

import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import type { Job, MeetingSummary, Source, Stamp, TrackRecord, VaultView } from "../lib/api-types.ts";
import { csvText, downloadCsv } from "../lib/csv.ts";
import { DEMO_STAMP } from "../lib/demo.ts";
import { usd } from "../lib/format.ts";
import { JOBS as JOB_TABLE } from "../lib/jobs.ts";
import {
  axisTicks,
  baselineAt,
  breakdownTotal,
  demoLedger,
  filterLog,
  hedgeNet,
  hedgeTotal,
  inSol,
  JOB_INFO,
  JOB_ORDER,
  type LedgerSection,
  type LedgerView,
  type LogRow,
  lastBeats,
  ledgerFromRecord,
  logCsv,
  lstTotalSol,
  priceAxis,
  type RangeHistory,
  type RowKind,
  scoredCounts,
  scoredJobs,
  scoreText,
  spanText,
  tierSteps,
  type ValueSeries,
} from "../lib/ledger.ts";
import { lstLine } from "../lib/lst.ts";
import { type PoolOption, pairOf, poolById, poolForVault, withPrice } from "../lib/pools.ts";
import { segmentOut } from "../lib/position.ts";
import { SOL_VAULT } from "../lib/vault-demo.ts";
import { shortAddress } from "../lib/wallet.tsx";
import { Avatar } from "./characters.tsx";
import { Icon, Pips } from "./icons.tsx";
import { Side } from "./side.tsx";
import { CoinGeckoNote, SourceTag, Tool } from "./sources.tsx";
import { LstIcon, SolanaLogo } from "./tokens.tsx";
import { UNCONFIRMED } from "./vault-cards.tsx";
import { VaultTop } from "./vault-top.tsx";

/**
 * Track record: how each job did against its own baseline, the tier each job earned or was given, the vault against
 * just holding (USD or SOL) with the P&L breakdown that adds up to it, range and paper-hedge history, LVR expected vs.
 * realized, and the Memo log with CSV export. SOL/USDC is the design's demo; a real vault reads the agent API and shows
 * "—" where the API has nothing yet.
 */

const DASH = "—";
const KIND_INFO: Record<RowKind, { name: string; pill: string }> = {
  lp: { name: JOB_INFO.lp.name, pill: JOB_INFO.lp.pill },
  hedge: { name: JOB_INFO.hedge.name, pill: JOB_INFO.hedge.pill },
  rebalance: { name: JOB_INFO.rebalance.name, pill: JOB_INFO.rebalance.pill },
  lst: { name: JOB_INFO.lst.name, pill: JOB_INFO.lst.pill },
  tier: { name: "Tier change", pill: "lilac" },
};

/** A sign only when the rounded figure isn't zero ("0.0%", not "−0.0%"). */
const signed = (n: number, digits: number) => {
  const r = Number(n.toFixed(digits));
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(n).toFixed(digits)}`;
};
const signedPct = (share: number, digits = 1) => `${signed(share * 100, digits)}%`;
const signedUsd = (n: number) => {
  const r = Math.round(n * 100);
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${usd(Math.abs(n))}`;
};
/** A dollar figure that may be negative: "−$0.18". */
const plainUsd = (n: number) => (Math.round(n * 100) < 0 ? `−${usd(-n)}` : usd(Math.abs(n)));
const daysText = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
/** Mint up, coral down, plain when the shown figure rounds to zero (`step` is its last shown digit: 0.01 for cents). */
const tone = (n: number | null, step: number) => {
  const r = n === null ? 0 : Math.round(n / step);
  return r === 0 ? "var(--text)" : r > 0 ? "var(--mint)" : "var(--coral)";
};
/** "12-08" from an ISO time (UTC, as the agent writes times). */
const md = (iso: string) => iso.slice(5, 10);
const mdhm = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;

// ---------------------------------------------------------------------------------------------------------- screens

/** The SOL/USDC demo: the design's week, every number stamped demo. */
export function DemoRecordScreen() {
  const ledger = useMemo(() => demoLedger(), []);
  return <RecordLayout id="sol-usdc" view={SOL_VAULT} pool={poolById("sol-usdc")} demo ledger={ledger} />;
}

/** A real vault: its VaultView and TrackRecord from the agent API. */
export function LiveRecordScreen({ id }: { id: string }) {
  const base = `/vaults/${encodeURIComponent(id)}`;
  const view = useAgent<VaultView>(base);
  const record = useAgent<TrackRecord>(`${base}/record`);
  const meetings = useAgent<MeetingSummary[]>(`${base}/meetings`);
  if (view.state !== "ok" || record.state !== "ok") {
    const state = view.state !== "ok" ? view.state : record.state;
    return (
      <div className="app no-right">
        <Side active={id} />
        <main className="main">
          <div className="rec">
            <div className="card sec" data-card="record-state">
              <b>{shortAddress(id)}</b>
              <div className="note">
                {state === "loading"
                  ? "Reading this vault’s track record from the agent…"
                  : state === "missing"
                    ? "The agent doesn’t follow this vault yet, so it has no track record."
                    : "The agent can’t be reached right now, so there is no track record to show. Try again in a moment."}
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }
  const v = view.data;
  const pool = withPrice(poolForVault(v), v.price);
  return (
    <RecordLayout
      id={id}
      view={v}
      pool={pool}
      demo={false}
      ledger={{
        ...ledgerFromRecord(record.data, v, meetings.state === "ok" ? meetings.data : []),
        base: pairOf(v, pool).base,
        priceDecimals: pool.priceDecimals,
      }}
    />
  );
}

function RecordLayout({
  id,
  view,
  pool,
  demo,
  ledger,
}: {
  id: string;
  view: VaultView;
  pool: PoolOption;
  demo: boolean;
  ledger: LedgerView;
}) {
  const href = `/vaults/${encodeURIComponent(id)}`;
  return (
    <div className="app no-right">
      <Side active={id} demo={demo} latest={demo ? null : view} />
      <main className="main">
        <VaultTop view={view} pool={pool} tab="record" councilHref={href} recordHref={`${href}/record`} />
        <TrackRecordBody ledger={ledger} />
      </main>
    </div>
  );
}

export function TrackRecordBody({ ledger }: { ledger: LedgerView }) {
  const stamp = ledger.stamp;
  return (
    <div className="rec" data-testid="track-record">
      <Tiles ledger={ledger} />
      <BaselineCard ledger={ledger} />
      <div className="grid2">
        <TierChart ledger={ledger} />
        <ClimbTable ledger={ledger} />
      </div>
      <JobCards ledger={ledger} />
      <RangeCard
        range={ledger.range}
        stamp={ledger.tags.range?.stamp ?? stamp}
        base={ledger.base}
        dp={ledger.priceDecimals}
      />
      <div className="grid2 even">
        <LvrCard ledger={ledger} />
        <HedgeCard ledger={ledger} />
      </div>
      <Agents ledger={ledger} />
      <LogCard ledger={ledger} />
      <div className="recfoot">
        <SourceTag source="devnet" />
        <span className="cgnote plain">executed on Solana devnet</span>
        <SourceTag source="mainnet-data" />
        <span className="cgnote plain">computed from mainnet data</span>
        <SourceTag source="paper" />
        <span className="cgnote plain">calculated only</span>
        {stamp.provider === "demo" && (
          <>
            <SourceTag source="devnet" stamp={DEMO_STAMP} />
            <span className="cgnote plain">sample numbers from the design until the agent serves them</span>
          </>
        )}
        <span style={{ marginLeft: "auto" }}>
          <CoinGeckoNote />
        </span>
      </div>
    </div>
  );
}

/** A source tag; `on={false}` drops it where the value is "—" (a tag on nothing would claim a source for it). */
/** A section's tag: the agent's own source and stamp when it sent the section, else the design's default. */
function SectionTag({
  ledger,
  section,
  source,
  on = true,
}: {
  ledger: LedgerView;
  section: LedgerSection;
  source: Source;
  on?: boolean;
}) {
  const t = ledger.tags[section];
  return <Tag source={t?.source ?? source} stamp={t?.stamp ?? ledger.stamp} on={on} />;
}

function Tag({ source, stamp, on = true }: { source: Source; stamp: Stamp; on?: boolean }) {
  if (!on) return null;
  return <SourceTag source={source} stamp={stamp} />;
}

/** A section the agent API doesn't serve yet: its heading and a dash. */
function NotYet({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="card sec" data-empty="true">
      <h3>{title}</h3>
      <div className="big-dash">{DASH}</div>
      <div className="note">{children ?? "The agent API doesn’t serve this yet."}</div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------ tiles

/** The vault's gap to just holding at the end of the series (share of the start value), or null. */
function gapShare(l: LedgerView): number | null {
  if (!l.series) return null;
  const end = baselineAt(l.series, l.series.price.length - 1);
  return end.vault - end.hold;
}

/** Why there is no paper hedge result yet: at Tier 0 every hedge waits for the owner's approval. */
function noHedgeYet(ledger: LedgerView): string {
  return ledger.tiers.hedge.tier === 0
    ? "No paper hedge yet · at Tier 0 each one waits for your approval"
    : "No paper hedge has run yet";
}

function Tiles({ ledger }: { ledger: LedgerView }) {
  const counts = scoredCounts(ledger.results);
  // Only a SOL vault has the LST job.
  const jobs = scoredJobs(ledger.base);
  const scored = jobs.reduce((a, j) => a + counts[j].scored, 0);
  const beat = jobs.reduce((a, j) => a + counts[j].beat, 0);
  const gap = gapShare(ledger);
  const h = ledger.hedge;
  return (
    <div className="tiles">
      <div className="card tile">
        <div className="l">Scored calls · {jobs.length} jobs</div>
        <div className="n" data-testid="scored">
          {scored}
        </div>
        <div className="s">
          LP {counts.lp.scored} · Rebalance {counts.rebalance.scored} · Hedge {counts.hedge.scored}
          {ledger.base === "SOL" && ` · LST ${counts.lst.scored}`}
        </div>
      </div>
      <div className="card tile">
        <div className="l">Beat the baseline</div>
        <div className="n">
          {beat}
          <span className="of"> / {scored}</span>
        </div>
        <div className="s">Holds and failures are logged, not scored</div>
      </div>
      <div className="card tile">
        <div className="l">
          Vault vs. just holding <SectionTag ledger={ledger} section="series" source="devnet" on={gap !== null} />
        </div>
        <div className="n" style={{ color: tone(gap, 0.001) }} data-testid="tile-gap">
          {gap === null ? DASH : signedPct(gap)}
        </div>
        <div className="s">Since {md(ledger.startedAt)} · test tokens</div>
      </div>
      <div className="card tile">
        <div className="l">
          Hedge swing cut <SectionTag ledger={ledger} section="hedge" source="paper" on={h !== null} />
        </div>
        <div className="n" style={{ color: "var(--amber)" }}>
          {h ? signedPct(h.swingCut, 0) : DASH}
        </div>
        <div className="s">
          {h
            ? `Max drawdown ${(h.ddFrom * 100).toFixed(1)}% → ${(h.ddTo * 100).toFixed(1)}% · after funding`
            : noHedgeYet(ledger)}
        </div>
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------------------------------- baseline chart

type BaseKey = "vault" | "hold" | "sol" | "usdc";
const BASES: { k: BaseKey; name: string; color: string }[] = [
  { k: "vault", name: "Familiar vault", color: "var(--ember)" },
  { k: "hold", name: "Just holding · start mix", color: "#c9c9d6" },
  { k: "sol", name: "All SOL", color: "#9945ff" },
  { k: "usdc", name: "All USDC", color: "#3e73c4" },
];

/** A baseline's name; "All SOL" names the vault's base token ("All JUP"). */
function baseName(x: (typeof BASES)[number], base: string): string {
  return x.k === "sol" ? `All ${base}` : x.name;
}

/** Each baseline's value against the start at point i, in the chosen unit ("SOL" = the pool's base token). */
function baseValue(s: ValueSeries, i: number, k: BaseKey, unit: "USD" | "SOL"): number {
  const v = baselineAt(s, i)[k];
  return unit === "SOL" ? inSol(s, i, v) : v;
}

function BaselineCard({ ledger }: { ledger: LedgerView }) {
  const [unit, setUnit] = useState<"USD" | "SOL">("USD");
  const [on, setOn] = useState<Record<BaseKey, boolean>>({ vault: true, hold: true, sol: true, usdc: false });
  const s = ledger.series;
  const b = ledger.breakdown;
  const ready = Boolean(s && b && ledger.startUsd);
  const title = (
    <>
      Vault vs. just holding · {s ? spanText(s.days) : "7 days"}{" "}
      <SectionTag ledger={ledger} section="series" source="devnet" on={ready} />
    </>
  );
  if (!s || !b || !ledger.startUsd)
    return (
      <NotYet title={title}>
        The value path and its breakdown come once the agent records the vault’s value over time.
      </NotYet>
    );
  const last = s.price.length - 1;
  const total = breakdownTotal(b);
  const gap = total / ledger.startUsd;
  const solMove = (s.price[last] ?? 0) / (s.price[0] ?? 1) - 1;
  const hedge = ledger.hedgePnl ? hedgeTotal(ledger.hedgePnl) : null;
  const cells: [string, number, Source][] = [
    ["Fees", b.fees, "devnet"],
    ["LVR · price drift", b.lvr, "mainnet-data"],
    ["Rebalance", b.rebalance, "devnet"],
    // Only a SOL vault stakes into JitoSOL; a JUP vault's breakdown has no LST part.
    // Shown on a JUP vault only if the agent counted some, so the parts still add up to the total.
    ...(ledger.base === "SOL" || Math.round(b.lstYield * 100) !== 0
      ? [["JitoSOL yield", b.lstYield, "devnet"] as [string, number, Source]]
      : []),
    ["Swap and tx costs", b.costs, "devnet"],
    // The left-over when it came out as a gain (short-stretch price noise, a deposit): shown only when it isn't zero.
    ...(Math.round((b.other ?? 0) * 100) !== 0 ? [["Other", b.other ?? 0, "devnet"] as [string, number, Source]] : []),
  ];
  return (
    <div className="card sec" data-card="baseline">
      <h3 className="baseh">
        {title}
        <span className="tgls">
          {BASES.map((x) => (
            <button
              key={x.k}
              type="button"
              className={`tgl${on[x.k] ? " on" : ""}`}
              style={{ "--c": x.color } as React.CSSProperties}
              aria-pressed={on[x.k]}
              disabled={x.k === "vault"}
              onClick={() => setOn((o) => ({ ...o, [x.k]: !o[x.k] }))}
            >
              <i>{on[x.k] ? "✓" : ""}</i>
              {baseName(x, ledger.base)}
            </button>
          ))}
        </span>
        <span className="seg" style={{ marginLeft: "auto" }}>
          {(["USD", "SOL"] as const).map((u) => (
            <button key={u} type="button" className={unit === u ? "on" : ""} onClick={() => setUnit(u)}>
              {u === "SOL" ? ledger.base : u}
            </button>
          ))}
        </span>
      </h3>
      <div className="chartx">
        <BaselineChart s={s} unit={unit} on={on} />
      </div>
      <div className="bcards">
        {BASES.map((x) => {
          const v = baseValue(s, last, x.k, unit);
          return (
            <div key={x.k} className={on[x.k] ? "" : "off"} data-base={x.k}>
              <b style={{ color: x.k === "vault" && Math.round(v / 0.001) > 0 ? "var(--mint)" : "var(--text)" }}>
                {signedPct(v)}
              </b>
              <span>
                <i style={{ background: x.color }} />
                {baseName(x, ledger.base)}
              </span>
            </div>
          );
        })}
      </div>
      <div className="brk" data-testid="breakdown" style={{ "--cells": cells.length + 2 } as CSSProperties}>
        <div>
          <small>vs. just holding</small>
          <b style={{ color: tone(total, 0.01) }} data-testid="breakdown-total">
            {signedPct(gap)} · {signedUsd(total)}
          </b>
        </div>
        {cells.map(([name, value, source]) => (
          <div key={name} data-part={name}>
            <small>
              {name}
              <SectionTag ledger={ledger} section="breakdown" source={source} />
            </small>
            <b style={{ color: tone(value, 0.01) }}>{signedUsd(value)}</b>
          </div>
        ))}
        <div className="paper">
          <small>
            LP hedge
            <SectionTag ledger={ledger} section="hedgePnl" source="paper" />
          </small>
          <b>{hedge === null ? DASH : signedUsd(hedge)}</b>
        </div>
      </div>
      <div className="note">
        {unit === "USD"
          ? `In dollars. ${ledger.base} ${Math.round(solMove * 1000) === 0 ? "barely moved," : solMove < 0 ? "fell" : "rose"} ${Math.abs(solMove * 100).toFixed(1)}% over ${spanText(s.days)}, so the lines follow it; the vault’s gap to just holding is ${signedPct(gap)}.`
          : `In ${ledger.base}. All ${ledger.base} is the flat line here; above it means the vault holds more ${ledger.base}-worth than if you had kept only ${ledger.base}.`}{" "}
        Your deposits and withdrawals are taken out, so they are no gain or loss: the vault line is the start value
        grown by the vault’s own return, the same measure as the position card’s vs. just holding. The breakdown adds up
        to the {signedUsd(total)} gap to just holding. The paper hedge is shown but not added: it never traded.{" "}
        {ledger.tags.breakdown?.source === "devnet" ? (
          `Fees are what the vault’s LP earned on devnet; LVR is what is left once the other parts are counted, when it is a loss${Math.round((b.other ?? 0) * 100) !== 0 ? ", and Other when it came out as a gain (price noise over a short stretch, the devnet pool against mainnet prices, a deposit)" : ""}.`
        ) : (
          <>
            Fees and LVR are scored on mainnet Orca prices
            <Tool name="coingecko.pool_trades" />.
          </>
        )}
      </div>
    </div>
  );
}

function BaselineChart({ s, unit, on }: { s: ValueSeries; unit: "USD" | "SOL"; on: Record<BaseKey, boolean> }) {
  const W = 1100;
  const H = 240;
  const P = { l: 44, r: 14, t: 12, b: 26 };
  const n = s.price.length;
  const shown = BASES.filter((x) => on[x.k]);
  const lines = shown.map((x) => Array.from({ length: n }, (_, i) => baseValue(s, i, x.k, unit) * 100));
  const all = [0, ...lines.flat()];
  const lo = Math.floor(Math.min(...all) - 0.5);
  const hi = Math.ceil(Math.max(...all) + 0.5);
  const x = (i: number) => P.l + (i / (n - 1)) * (W - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - lo) / (hi - lo)) * (H - P.t - P.b);
  const step = hi - lo > 8 ? 2 : 1;
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const marks = axisTicks(s.start, s.days);
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Vault and baselines in ${unit}`}>
      {ticks.map((v) => (
        <g key={v}>
          <line
            x1={P.l}
            x2={W - P.r}
            y1={y(v)}
            y2={y(v)}
            stroke="var(--line)"
            strokeDasharray={v ? "2 4" : undefined}
          />
          <text x={P.l - 8} y={y(v) + 4} fill="var(--dim)" fontSize="11" textAnchor="end">
            {v > 0 ? "+" : ""}
            {v}%
          </text>
        </g>
      ))}
      {marks.map((m) => (
        <text
          key={m.label}
          x={x((n - 1) * m.at)}
          y={H - 6}
          fill="var(--dim)"
          fontSize="11"
          textAnchor={m.at === 0 ? "start" : m.at > 0.97 ? "end" : "middle"}
        >
          {m.label}
        </text>
      ))}
      {shown.map((b, j) => (
        <path
          key={b.k}
          d={(lines[j] ?? []).map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}
          fill="none"
          stroke={b.color}
          strokeWidth={b.k === "vault" ? 2.6 : 1.6}
          strokeLinejoin="round"
          strokeOpacity={b.k === "vault" ? 1 : 0.85}
        />
      ))}
      {shown.map((b, j) => (
        <circle key={b.k} cx={x(n - 1)} cy={y(lines[j]?.[n - 1] ?? 0)} r="3.5" fill={b.color} />
      ))}
    </svg>
  );
}

// ------------------------------------------------------------------------------------------------------ tier chart

function TierChart({ ledger }: { ledger: LedgerView }) {
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const steps = tierSteps(ledger.tierChanges, ledger.startedAt, ledger.tiers);
  const W = 640;
  const H = 250;
  const P = { l: 34, r: 14, t: 14, b: 26 };
  const D = 7;
  const x = (d: number) => P.l + (Math.min(d, D) / D) * (W - P.l - P.r);
  const y = (t: number) => P.t + (3 - t) * ((H - P.t - P.b) / 3);
  const off: Record<Job, number> = { lp: 0, rebalance: 4, hedge: -4, lst: 8 };
  const t0 = Date.parse(ledger.startedAt);
  const lpCap = ledger.tiers.lp.cap;
  // Only a SOL vault has the LST job (idle SOL to stake).
  const jobs = scoredJobs(ledger.base);
  return (
    <div className="card sec" style={{ position: "relative" }} data-card="tiers">
      <h3>
        Tier per job · {D} days
        <span className="legend">
          {jobs.map((j) => (
            <span key={j}>
              <svg width="18" height="10" aria-hidden="true">
                <line
                  x1="0"
                  x2="18"
                  y1="5"
                  y2="5"
                  stroke={JOB_INFO[j].color}
                  strokeWidth="2"
                  strokeDasharray={JOB_INFO[j].paper ? "5 4" : undefined}
                />
              </svg>
              {JOB_INFO[j].name}
              {JOB_INFO[j].paper ? " · paper" : ""}
            </span>
          ))}
          <span>
            <svg width="12" height="12" aria-hidden="true">
              <circle cx="6" cy="6" r="5" fill="var(--muted)" />
            </svg>
            By results
          </span>
          <span>
            <svg width="12" height="12" aria-hidden="true">
              <rect x="1" y="1" width="10" height="10" rx="2.5" fill="var(--muted)" />
            </svg>
            Set by you
          </span>
        </span>
      </h3>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Tier per job over the days">
        {[0, 1, 2, 3].map((t) => (
          <g key={t}>
            <line
              x1={P.l}
              x2={W - P.r}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--line)"
              strokeDasharray={t ? "2 4" : undefined}
            />
            <text x={P.l - 10} y={y(t) + 4} fill="var(--dim)" fontSize="11" textAnchor="end">
              {t}
            </text>
          </g>
        ))}
        <line
          x1={P.l}
          x2={W - P.r}
          y1={y(lpCap) - 1}
          y2={y(lpCap) - 1}
          stroke="var(--ember)"
          strokeOpacity=".45"
          strokeDasharray="6 4"
        />
        <text x={W - P.r} y={y(lpCap) - 8} fill="var(--ember)" fillOpacity=".8" fontSize="11" textAnchor="end">
          LP cap
        </text>
        {Array.from({ length: D }, (_, d) => d).map((d) => (
          <text key={`day-${d}`} x={x(d + 0.5)} y={H - 6} fill="var(--dim)" fontSize="11" textAnchor="middle">
            {md(new Date(t0 + d * 86_400_000).toISOString())}
          </text>
        ))}
        {jobs.map((j) => {
          const S = steps[j];
          const o = off[j];
          let d = `M${x(0)},${y(S[0]?.tier ?? 0) + o}`;
          for (const st of S.slice(1)) d += ` H${x(st.d)} V${y(st.tier) + o}`;
          d += ` H${x(D)}`;
          return (
            <path
              key={j}
              d={d}
              fill="none"
              stroke={JOB_INFO[j].color}
              strokeWidth="2"
              strokeLinejoin="round"
              strokeDasharray={JOB_INFO[j].paper ? "5 4" : undefined}
            />
          );
        })}
        {jobs.flatMap((j) =>
          steps[j].slice(1).map((st) => {
            const cx = x(st.d);
            const cy = y(st.tier) + off[j];
            const c = JOB_INFO[j].color;
            const text = `${st.by === "owner" ? "Set by you" : "By results"} · ${st.text}`;
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: the same text is in the log below; hover only adds it here
              <g
                key={`${j}-${st.d}`}
                data-step={j}
                onMouseEnter={() => setTip({ x: cx / W, y: cy / H, text })}
                onMouseLeave={() => setTip(null)}
              >
                <title>{text}</title>
                <circle cx={cx} cy={cy} r="14" fill="transparent" />
                {st.by === "owner" ? (
                  <rect
                    x={cx - 6}
                    y={cy - 6}
                    width="12"
                    height="12"
                    rx="3"
                    fill={c}
                    stroke="var(--panel)"
                    strokeWidth="2"
                  />
                ) : (
                  <circle cx={cx} cy={cy} r="6" fill={c} stroke="var(--panel)" strokeWidth="2" />
                )}
              </g>
            );
          }),
        )}
      </svg>
      {tip && (
        <div className="tip show" style={{ left: `calc(20px + ${tip.x} * (100% - 40px))`, top: `${tip.y * 100}%` }}>
          {tip.text}
        </div>
      )}
      {ledger.tierChanges.length === 0 && <div className="note">No tier changes yet.</div>}
    </div>
  );
}

/** LP cooldowns per tier (minutes), as the agent's policy and the program enforce them (sol/agent jobs.ts). */
const LP_COOLDOWN = [null, 30, 15, 5] as const;

function ClimbTable({ ledger }: { ledger: LedgerView }) {
  const share = (k: "lp" | "rebalance" | "lst", t: number) => JOB_TABLE.find((j) => j.key === k)?.share?.[t] ?? 0;
  const delta = (t: number) => JOB_TABLE.find((j) => j.key === "hedge")?.pctOfDelta?.[t] ?? 0;
  const cur = ledger.tiers.lp.tier;
  const p = (v: number) => (v ? `${Math.round(v * 100)}%` : DASH);
  return (
    <div className="card sec">
      <h3>How each job climbs</h3>
      <div className="tw">
        <table className="t tight">
          <thead>
            <tr>
              <th>Tier</th>
              <th>LP · per move</th>
              <th>└ LP hedge</th>
              <th>Rebalance</th>
              {ledger.base === "SOL" && <th>LST</th>}
            </tr>
          </thead>
          <tbody>
            {[0, 1, 2, 3].map((t) => (
              <tr key={t} className={t === cur ? "cur" : ""}>
                <td>
                  <span className="tiern">
                    <Pips n={t} cap={3} />
                    <b className="num">{t}</b>
                  </span>
                </td>
                <td className="num">{t ? `${p(share("lp", t))} · ${LP_COOLDOWN[t]} min` : DASH}</td>
                <td className="num">{t ? `${delta(t)}% of delta` : "off"}</td>
                <td className="num">{p(share("rebalance", t))}</td>
                {ledger.base === "SOL" && <td className="num">{p(share("lst", t))}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pills">
        <span className="pill mint">↑ 4 of the job’s last 5 beat its baseline</span>
        <span className="pill coral">↓ one call &gt;1% worse</span>
        <span className="pill lilac">Cap per job is yours</span>
      </div>
      <div className="basel">
        <span>LP range</span>
        <b>vs. just holding</b>
        <span>└ LP hedge</span>
        <b>vs. unhedged LP · paper</b>
        <span>Rebalance</span>
        <b>vs. not rebalancing</b>
        {ledger.base === "SOL" && (
          <>
            <span>LST</span>
            <b>vs. just holding SOL</b>
          </>
        )}
      </div>
      <div className="note">
        Sizes are % of the vault; the LP hedge is % of LP delta. Each job has its own tier and baseline. A bad hedge
        call never lowers the LP tier. The vault program enforces the same limits on devnet.
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------- job cards

function JobCard({
  job,
  ledger,
  big,
  line,
  extra,
  sub = false,
}: {
  job: Job;
  ledger: LedgerView;
  big: { text: string; color: string };
  line: string;
  extra: ReactNode;
  sub?: boolean;
}) {
  const info = JOB_INFO[job];
  const t = ledger.tiers[job];
  const dots = lastBeats(ledger.results, job);
  return (
    <div className={`card jobc${sub ? " sub" : ""}`} data-job={job}>
      <div className="hd">
        {job === "lst" && <LstIcon size={18} />}
        <span className={`pill ${info.pill}`}>{info.name}</span>
        {job === "hedge" && <span className="prot">protects the LP range</span>}
        <Pips n={t.tier} cap={t.cap} />
        <span className="num" style={{ fontSize: 13 }}>
          Tier {t.tier}
        </span>
        <Tag source={info.paper ? "paper" : "devnet"} stamp={ledger.stamp} />
        <span className="base">{info.baseline}</span>
      </div>
      <div className="bigrow">
        <span className="big" style={{ color: big.color }}>
          {big.text}
        </span>
        <span className="s">{line}</span>
      </div>
      <div className="dotrow">
        <span className="dots">
          {dots.map((d, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed order, oldest first
            <i key={i} style={{ background: d ? "var(--mint)" : "var(--coral)" }} />
          ))}
        </span>
        <span className="s">
          {dots.length
            ? `last ${dots.length} · ${dots.filter(Boolean).length} beat the baseline`
            : "nothing scored yet"}
        </span>
      </div>
      <div className="s">{extra}</div>
    </div>
  );
}

function JobCards({ ledger }: { ledger: LedgerView }) {
  const c = scoredCounts(ledger.results);
  const gap = gapShare(ledger);
  // The demo log carries LST results in SOL (the design's card); the API scores them as a share of the vault.
  const lstInSol = ledger.log.some((r) => r.kind === "lst" && r.score?.unit === "sol");
  const lst = lstInSol
    ? lstTotalSol(ledger.log)
    : ledger.results.filter((r) => r.job === "lst").reduce((a, r) => a + r.vsBaseline, 0);
  const hedge = ledger.hedgePnl ? hedgeTotal(ledger.hedgePnl) : null;
  const rbSum = ledger.results.filter((r) => r.job === "rebalance").reduce((a, r) => a + r.vsBaseline, 0);
  return (
    <div className="jobs4">
      <div className="lpgrp">
        <JobCard
          job="lp"
          ledger={ledger}
          big={{ text: gap === null ? DASH : signedPct(gap), color: tone(gap, 0.001) }}
          line={`${c.lp.scored} scored · ${c.lp.beat} beat holding`}
          extra={
            <>
              Fees and LVR scored from 30 days of mainnet Orca {ledger.base}/USDC prices
              <Tool name="coingecko.pool_trades" />. Our devnet pool’s own volume never counts.
            </>
          }
        />
        <JobCard
          job="hedge"
          sub
          ledger={ledger}
          big={{ text: ledger.hedge ? signedPct(ledger.hedge.swingCut, 0) : DASH, color: "var(--amber)" }}
          line={hedge === null ? `${c.hedge.scored} scored` : `swing cut · net ${signedUsd(hedge)} after funding`}
          extra={
            <>
              Covers the {ledger.base} inside the LP{ledger.base === "SOL" ? ", not the JitoSOL" : ""}. Removes price
              direction, not LVR. Scored as swing and drawdown cut minus funding and cost
              <Tool name="hedge_paper" />. No order is ever placed.
            </>
          }
        />
      </div>
      <div className="jobcol">
        <JobCard
          job="rebalance"
          ledger={ledger}
          big={{
            text: c.rebalance.scored ? signedPct(rbSum, 2) : DASH,
            color: tone(c.rebalance.scored ? rbSum : null, 0.0001),
          }}
          line={`${c.rebalance.scored} scored · ${c.rebalance.beat} beat not rebalancing`}
          extra={
            <>
              Swap cost from mainnet pool depth
              <Tool name="rebalance_economics" />. Holds when the gain is under 2× the cost.
            </>
          }
        />
        {ledger.base === "SOL" && (
          <JobCard
            job="lst"
            ledger={ledger}
            big={{
              text: !c.lst.scored ? DASH : lstInSol ? `${signed(lst, 4)} SOL` : signedPct(lst, 2),
              color: tone(c.lst.scored ? lst : null, 0.0001),
            }}
            line={`${c.lst.scored} scored · ${c.lst.beat} beat holding SOL`}
            extra={
              <>
                Idle SOL left after LP moves goes into our devnet stake pool
                <Tool name="stake_pool" />. {ledger.lst ? `${lstLine(ledger.lst)}.` : `JitoSOL yield ${DASH}.`}
                <Tool name="lst_economics" />
              </>
            }
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- range chart

function RangeCard({ range, stamp, base, dp }: { range: RangeHistory | null; stamp: Stamp; base: string; dp: number }) {
  const title = (
    <>
      LP range and hedge{range ? ` · last ${spanText(range.hours / 24)}` : ""}{" "}
      <Tag source="devnet" stamp={stamp} on={range !== null} />
      {/* Demo numbers carry one Demo tag, not two. */}
      <Tag source="paper" stamp={stamp} on={range !== null && stamp.provider !== "demo"} />
    </>
  );
  if (!range)
    return <NotYet title={title}>Range history comes once the agent keeps the vault’s moves over time.</NotYet>;
  const moves = range.ranges.filter((r) => r.memo !== null).map((r) => `#${r.memo}`);
  const forced = range.ranges.some((r) => r.forced);
  const anyOut = range.ranges.some(segmentOut);
  // Out of the pool at the end: no LP left for the paper short to follow.
  const endsOut = range.ranges.length > 0 && segmentOut(range.ranges[range.ranges.length - 1] ?? { h: 0 });
  const first = range.shorts.find((s) => !s.shadow);
  const lastShort = range.shorts.at(-1);
  return (
    <div className="card sec" data-card="range">
      <h3>
        {title}
        <span className="legend">
          <span>
            <svg width="18" height="10" aria-hidden="true">
              <line x1="0" x2="18" y1="5" y2="5" stroke="#c9c9d6" strokeWidth="2" />
            </svg>
            {base} price · our pool
          </span>
          <span>
            <svg width="18" height="10" aria-hidden="true">
              <line x1="0" x2="18" y1="5" y2="5" stroke="var(--mint)" strokeWidth="2" />
            </svg>
            Range
          </span>
          {anyOut && (
            <span>
              <svg width="18" height="10" aria-hidden="true">
                <line x1="0" x2="18" y1="5" y2="5" stroke="var(--dim)" strokeWidth="1.5" strokeDasharray="4 3" />
              </svg>
              Out of the pool
            </span>
          )}
          <span>
            <svg width="12" height="12" aria-hidden="true">
              <circle cx="6" cy="6" r="5" fill="var(--ember)" />
            </svg>
            Moved
          </span>
          <span>
            <svg width="12" height="12" aria-hidden="true">
              <path d="M2,2 L10,10 M10,2 L2,10" stroke="var(--coral)" strokeWidth="2" />
            </svg>
            Rejected
          </span>
          <span>
            <svg width="12" height="12" aria-hidden="true">
              <rect x="3" y="3" width="6" height="6" transform="rotate(45 6 6)" fill="var(--muted)" />
            </svg>
            Held
          </span>
          <span>
            <svg width="14" height="10" aria-hidden="true">
              <rect x="0" y="1" width="14" height="8" rx="2" fill="var(--amber)" fillOpacity=".75" />
            </svg>
            Paper short
          </span>
        </span>
      </h3>
      <div className="chartx">
        <RangeChart r={range} base={base} dp={dp} />
      </div>
      <div className="note">
        {moves.length > 0
          ? `Each ${anyOut ? "move or exit" : "move"} is one Memo on devnet (${moves.join(", ")}). `
          : ""}
        Holds and rejected moves moved nothing and are logged, not scored.
        {forced
          ? " A move marked forced was a rehearsal’s, not the formula’s: the tier and your signature still applied, and it is not scored."
          : ""}
        {first && lastShort && !endsOut
          ? ` After the last move more ${base} sat in the LP, and the paper short followed from ${first.sol.toFixed(2)} to ${lastShort.sol.toFixed(2)} ${base}.`
          : ""}
      </div>
    </div>
  );
}

function RangeChart({ r, base, dp }: { r: RangeHistory; base: string; dp: number }) {
  const W = 1100;
  const H1 = 230;
  const H2 = 70;
  const P = { l: 44, r: 70, t: 26, b: 6 };
  const HE = r.hours;
  const edges = r.ranges.flatMap((g) => [g.lower, g.upper]);
  const { lo, hi, grid, step } = priceAxis([...edges, ...r.price]);
  // Grid labels need only the step's places (0.20, 0.21 · 56, 58); the edge labels keep the pool's.
  const gridDp = Math.max(0, Math.min(dp, -Math.floor(Math.log10(step) + 1e-9)));
  const x = (h: number) => P.l + (h / HE) * (W - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - lo) / (hi - lo)) * (H1 - P.t - P.b);
  const priceAt = (h: number) => r.price[Math.round((h / HE) * (r.price.length - 1))] ?? 0;
  const segEnd = (i: number) => r.ranges[i + 1]?.h ?? HE;
  // One edge path for the hours in the pool and one (dashed) for the hours out of it, where the bounds are the last range.
  const edge = (k: "lower" | "upper", out: boolean) => {
    let d = "";
    r.ranges.forEach((g, i) => {
      if (segmentOut(g) !== out) return;
      const prev = r.ranges[i - 1];
      const end = x(segEnd(i));
      d += prev && segmentOut(prev) === out ? ` V${y(g[k])} H${end}` : ` M${i ? x(g.h) : x(0)},${y(g[k])} H${end}`;
    });
    return d.trim();
  };
  const anyOut = r.ranges.some(segmentOut);
  const last = r.ranges.at(-1);
  const now = r.price.at(-1) ?? 0;
  const by = H1 + 10;
  const bh = 40;
  const maxShort = Math.max(1, ...r.shorts.map((s) => s.sol));
  const sy = (s: number) => by + bh - (s / maxShort) * bh;
  const t0 = Date.parse(r.start);
  const shadow = r.shorts.find((s) => s.shadow);
  const lastShort = r.shorts.at(-1);
  return (
    <svg
      className="chart"
      viewBox={`0 0 ${W} ${H1 + H2 + 20}`}
      style={{ overflow: "visible", minWidth: 640 }}
      role="img"
      aria-label="LP range, price and paper short over the last hours"
    >
      {grid.map((v) => (
        <g key={v}>
          <line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeDasharray="2 4" />
          <text x={P.l - 8} y={y(v) + 4} fill="var(--dim)" fontSize="11" textAnchor="end">
            {v.toFixed(gridDp)}
          </text>
        </g>
      ))}
      {r.ranges.map((g, i) => (
        <rect
          key={g.h}
          x={x(g.h)}
          y={y(g.upper)}
          width={x(segEnd(i)) - x(g.h)}
          height={y(g.lower) - y(g.upper)}
          fill={segmentOut(g) ? "var(--dim)" : "var(--mint)"}
          fillOpacity={segmentOut(g) ? ".04" : ".07"}
          data-out={segmentOut(g) ? "true" : undefined}
        />
      ))}
      <path d={edge("upper", false)} fill="none" stroke="var(--mint)" strokeWidth="1.6" />
      <path d={edge("lower", false)} fill="none" stroke="var(--mint)" strokeWidth="1.6" />
      {anyOut && (
        <>
          <path d={edge("upper", true)} fill="none" stroke="var(--dim)" strokeWidth="1.2" strokeDasharray="4 4" />
          <path d={edge("lower", true)} fill="none" stroke="var(--dim)" strokeWidth="1.2" strokeDasharray="4 4" />
        </>
      )}
      <path
        d={r.price
          .map((p, i) => `${i ? "L" : "M"}${x((i / (r.price.length - 1)) * HE).toFixed(1)},${y(p).toFixed(1)}`)
          .join(" ")}
        fill="none"
        stroke="#c9c9d6"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      {r.ranges.slice(1).map((g) => (
        <g key={g.h}>
          <line
            x1={x(g.h)}
            x2={x(g.h)}
            y1={P.t - 4}
            y2={H1 + H2 - 18}
            stroke="var(--ember)"
            strokeOpacity=".35"
            strokeDasharray="3 3"
          />
          <circle cx={x(g.h)} cy={y(g.upper)} r="5" fill="var(--ember)" stroke="var(--panel)" strokeWidth="2" />
          <text x={x(g.h)} y={P.t - 8} fill="var(--ember)" fontSize="11" fontWeight="700" textAnchor="middle">
            {g.memo !== null ? `#${g.memo}` : "you"}
            {g.forced ? " · forced" : ""}
          </text>
        </g>
      ))}
      {r.events.map((e) => {
        const cx = x(e.h);
        const cy = y(priceAt(e.h)) + 18;
        const c = e.kind === "failed" ? "var(--coral)" : "var(--muted)";
        return (
          <g key={e.memo}>
            {e.kind === "failed" ? (
              <path
                d={`M${cx - 4},${cy - 4} L${cx + 4},${cy + 4} M${cx + 4},${cy - 4} L${cx - 4},${cy + 4}`}
                stroke={c}
                strokeWidth="2.2"
                strokeLinecap="round"
              />
            ) : (
              <rect x={cx - 4} y={cy - 4} width="8" height="8" transform={`rotate(45 ${cx} ${cy})`} fill={c} />
            )}
            <text x={cx} y={cy + 18} fill={c} fontSize="11" textAnchor="middle">
              #{e.memo} {e.text}
            </text>
          </g>
        );
      })}
      <text x={W - P.r + 8} y={y(now) + 4} fill="var(--text)" fontSize="11" fontWeight="700">
        {now.toFixed(dp)}
      </text>
      {last && (
        <>
          <text
            x={W - P.r + 8}
            y={y(last.upper) + 4}
            fill={segmentOut(last) ? "var(--dim)" : "var(--mint)"}
            fontSize="11"
          >
            {last.upper.toFixed(dp)}
          </text>
          <text
            x={W - P.r + 8}
            y={y(last.lower) + 4}
            fill={segmentOut(last) ? "var(--dim)" : "var(--mint)"}
            fontSize="11"
          >
            {last.lower.toFixed(dp)}
          </text>
        </>
      )}
      {r.shorts.map((s, i) => {
        const end = r.shorts[i + 1]?.h ?? HE;
        return (
          <rect
            key={s.h}
            x={x(s.h)}
            y={sy(s.sol)}
            width={Math.max(0, x(end) - x(s.h) - 1)}
            height={by + bh - sy(s.sol)}
            rx="2"
            fill="var(--amber)"
            fillOpacity={s.shadow ? 0.12 : 0.75}
            stroke={s.shadow ? "var(--amber)" : undefined}
            strokeOpacity={s.shadow ? 0.5 : undefined}
            strokeDasharray={s.shadow ? "3 3" : undefined}
          />
        );
      })}
      <line x1={P.l} x2={W - P.r} y1={by + bh} y2={by + bh} stroke="var(--line)" />
      <text x={P.l - 8} y={by + bh - 2} fill="var(--dim)" fontSize="10.5" textAnchor="end">
        short
      </text>
      {shadow && (
        <text
          x={x((shadow.h + (r.shorts.find((s) => !s.shadow)?.h ?? HE)) / 2.6)}
          y={sy(shadow.sol) - 6}
          fill="var(--amber)"
          fillOpacity=".8"
          fontSize="11"
          textAnchor="middle"
        >
          shadow {shadow.sol.toFixed(2)} {base} · Hedge Tier 0, scored only
        </text>
      )}
      {lastShort && (
        <text x={W - P.r + 8} y={sy(lastShort.sol) + 10} fill="var(--amber)" fontSize="11" fontWeight="700">
          {lastShort.sol.toFixed(2)} {base}
        </text>
      )}
      {[0, 6, 12, 18, 24, 30, 36]
        .filter((h) => h <= HE)
        .map((h) => (
          <text key={h} x={x(h)} y={H1 + H2 + 14} fill="var(--dim)" fontSize="11" textAnchor={h ? "middle" : "start"}>
            {mdhm(new Date(t0 + h * 3_600_000).toISOString())}
          </text>
        ))}
    </svg>
  );
}

// --------------------------------------------------------------------------------------------------- LVR and hedge

function LvrCard({ ledger }: { ledger: LedgerView }) {
  const title = (
    <>
      LVR · expected vs. realized
      <SectionTag ledger={ledger} section="lvr" source="mainnet-data" on={Boolean(ledger.lvr?.length)} />
    </>
  );
  const days = ledger.lvr;
  if (!days || days.length === 0)
    return <NotYet title={title}>Expected and realized LVR come once the agent scores markouts.</NotYet>;
  const W = 560;
  const H = 200;
  const P = { l: 36, r: 10, t: 12, b: 24 };
  const M = Math.max(1, Math.ceil(Math.max(...days.flatMap((d) => [d.expected, d.realized])) * 4) / 4);
  const bw = (W - P.l - P.r) / days.length;
  const y = (v: number) => P.t + (1 - v / M) * (H - P.t - P.b);
  const exp = days.reduce((a, d) => a + d.expected, 0);
  const real = days.reduce((a, d) => a + d.realized, 0);
  const ticks = Array.from({ length: Math.round(M / 0.25) + 1 }, (_, i) => i * 0.25);
  return (
    <div className="card sec" data-card="lvr">
      <h3>
        {title}
        <span className="legend">
          <span>
            <i className="sw" style={{ background: "var(--lilac)" }} />
            Expected
          </span>
          <span>
            <i className="sw" style={{ background: "var(--coral)" }} />
            Realized · estimate
          </span>
        </span>
      </h3>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="LVR expected and realized per day">
        {ticks.map((v) => (
          <g key={v}>
            <line
              x1={P.l}
              x2={W - P.r}
              y1={y(v)}
              y2={y(v)}
              stroke="var(--line)"
              strokeDasharray={v ? "2 4" : undefined}
            />
            <text x={P.l - 8} y={y(v) + 4} fill="var(--dim)" fontSize="10.5" textAnchor="end">
              ${v.toFixed(2)}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const x0 = P.l + i * bw + bw * 0.18;
          const w = bw * 0.3;
          return (
            <g key={d.day}>
              <rect
                x={x0}
                y={y(d.expected)}
                width={w}
                height={y(0) - y(d.expected)}
                rx="3"
                fill="var(--lilac)"
                fillOpacity=".85"
              >
                <title>{`${d.day} expected $${d.expected.toFixed(2)}`}</title>
              </rect>
              <rect
                x={x0 + w + 3}
                y={y(d.realized)}
                width={w}
                height={y(0) - y(d.realized)}
                rx="3"
                fill="var(--coral)"
                fillOpacity=".8"
              >
                <title>{`${d.day} realized (markout) $${d.realized.toFixed(2)}`}</title>
              </rect>
              <text x={x0 + w + 1.5} y={H - 6} fill="var(--dim)" fontSize="11" textAnchor="middle">
                {d.day}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="note">
        {ledger.tags.lvr?.source === "devnet" ? (
          <>
            Expected is the kept range’s next-24 h LVR from mainnet prices <Tool name="move_economics" />. Realized is
            what is left of the vault’s gap to just holding once fees, rebalancing, yield and costs are counted.
          </>
        ) : (
          <>
            Realized LVR is a markout estimate: each mainnet trade is valued at the price 5 minutes later
            <Tool name="markout" />. Exchange candles on our CoinGecko plan are hourly, so this is an estimate, not an
            exact figure.
          </>
        )}{" "}
        {daysText(days.length)}: expected {plainUsd(exp)}, realized {plainUsd(real)}
        {exp >= 0.01 ? ` (${signedPct(real / exp - 1, 0)})` : ""}.
      </div>
    </div>
  );
}

function HedgeCard({ ledger }: { ledger: LedgerView }) {
  const title = (
    <>
      Hedge P&amp;L
      <SectionTag ledger={ledger} section="hedgePnl" source="paper" on={Boolean(ledger.hedgePnl?.length)} />
    </>
  );
  const days = ledger.hedgePnl;
  if (!days || days.length === 0) return <NotYet title={title}>{noHedgeYet(ledger)}.</NotYet>;
  const total = hedgeTotal(days);
  return (
    <div className="card sec" data-card="hedge">
      <h3>
        {title}
        <span className="aside">calculated only · not executed</span>
      </h3>
      <div className="tw">
        <table className="t">
          <thead>
            <tr>
              <th>Day</th>
              <th>Short</th>
              <th className="r">Price</th>
              <th className="r">Funding</th>
              <th className="r">Cost</th>
              <th className="r">Net</th>
              <th className="r">Swing</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.day}>
                <td className="num" style={{ color: "var(--muted)" }}>
                  {d.day}
                </td>
                <td className="num">
                  {d.shortSol.toFixed(2)} {ledger.base}
                </td>
                <td className="num r">{signedUsd(d.price)}</td>
                <td className="num r">{signedUsd(d.funding)}</td>
                <td className="num r">{signedUsd(d.cost)}</td>
                <td className="num r" style={{ fontWeight: 700 }}>
                  {signedUsd(hedgeNet(d))}
                </td>
                <td className="num r" style={{ fontWeight: 700, color: d.swing < 0 ? "var(--mint)" : "var(--coral)" }}>
                  {signedPct(d.swing, 0)}
                </td>
              </tr>
            ))}
            <tr className="sum">
              <td colSpan={5}>Net, {daysText(days.length)} · not added to the vault’s result</td>
              <td className="num r" style={{ fontWeight: 700 }} data-testid="hedge-total">
                {signedUsd(total)}
              </td>
              <td />
            </tr>
          </tbody>
        </table>
      </div>
      <div className="note">
        Price and funding from CoinGecko
        <Tool name="outside_signals" />. Net can be negative while the swing still shrinks: that is the point of a
        hedge.
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------- agents

function Agents({ ledger }: { ledger: LedgerView }) {
  const c = scoredCounts(ledger.results);
  const scored = JOB_ORDER.reduce((a, j) => a + c[j].scored, 0);
  const beat = JOB_ORDER.reduce((a, j) => a + c[j].beat, 0);
  const a = ledger.agents;
  return (
    <div>
      <div className="rtitle agt">
        BY AGENT
        <span>
          Scored at the same time. Only each job’s result moves that job’s tier. Every line is in the Memo log.
        </span>
      </div>
      <div className="agents">
        <div className="card">
          <div className="hd">
            <Avatar agent="lumen" size={36} />
            <div>
              <b>Lumen</b>
              <div className="s">Range forecast</div>
            </div>
            <span className="big">{a ? `${signed(Math.round((a.lumen.was - a.lumen.said) * 100), 0)} pts` : DASH}</span>
          </div>
          <div className="s">
            {a
              ? `Said ${Math.round(a.lumen.said * 100)}% of the time inside the range, it was ${Math.round(a.lumen.was * 100)}%. Average miss over the last 10 calls`
              : "Forecast misses come once the agent scores Lumen’s calls"}
            <Tool name="backtest_range" />.
          </div>
          <ProofLink url={null} label="Memo log · lumen" />
        </div>
        <div className="card">
          <div className="hd">
            <Avatar agent="nyx" size={36} />
            <div>
              <b>Nyx</b>
              <div className="s">Objections</div>
            </div>
            <span className="big">{a ? `${a.nyx.right} / ${a.nyx.of}` : DASH}</span>
          </div>
          <div className="s">
            {a ? (
              <>
                Right on {a.nyx.right} of {a.nyx.of} objections or shrunk moves. Against doing the original plan on the
                same mainnet prices: <b style={{ color: tone(a.nyx.savedUsd, 0.01) }}>{signedUsd(a.nyx.savedUsd)}</b>.
              </>
            ) : (
              "Objection results come once the agent scores Nyx’s calls."
            )}
          </div>
          <ProofLink url={null} label="Memo log · nyx" />
        </div>
        <div className="card">
          <div className="hd">
            <Avatar agent="kit" size={36} />
            <div>
              <b>Kit</b>
              <div className="s">Vault result · moves the tiers</div>
            </div>
            <span className="big">
              {beat} / {scored}
            </span>
          </div>
          <div className="s">Scored calls that beat their job’s baseline. Holds are logged but not scored.</div>
          <ProofLink url={null} label="Memo log · kit" />
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------- log

const FILTERS: [RowKind | "all", string][] = [
  ["all", "All"],
  ["lp", "LP range"],
  ["hedge", "LP hedge"],
  ["rebalance", "Rebalance"],
  ["lst", "LST"],
  ["tier", "Tier change"],
];

function scoreColor(r: LogRow): string {
  if (!r.score) return "var(--dim)";
  // The hedge's swing: less swing (negative) is the win.
  const good = r.score.unit === "swing" ? r.score.value < 0 : r.score.value > 0;
  return good ? "var(--mint)" : "var(--coral)";
}

function LogCard({ ledger }: { ledger: LedgerView }) {
  const [f, setF] = useState<RowKind | "all">("all");
  const rows = filterLog(ledger.log, f);
  return (
    <div className="card sec" data-card="log">
      <div className="filters">
        <h3 style={{ margin: 0 }}>Log</h3>
        <div className="seg">
          {FILTERS.filter(([k]) => k !== "lst" || ledger.base === "SOL").map(([k, t]) => (
            <button key={k} type="button" className={f === k ? "on" : ""} onClick={() => setF(k)}>
              {t}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn sm"
          data-export-log
          onClick={() => downloadCsv("familiar-sol-track-record.csv", csvText(logCsv(rows)))}
        >
          <Icon.down />
          Export CSV
        </button>
        {ledger.programExplorer ? (
          <a className="chip" href={ledger.programExplorer} target="_blank" rel="noreferrer">
            <SolanaLogo size={16} />
            familiar_vault · devnet
            <Icon.ext />
          </a>
        ) : (
          <span className="chip" title="Demo vault: no program account to open">
            <SolanaLogo size={16} />
            familiar_vault · devnet
          </span>
        )}
      </div>
      <div className="tw">
        <table className="t log">
          <thead>
            <tr>
              <th>Time</th>
              <th>Job</th>
              <th>What</th>
              <th className="r">vs. baseline</th>
              <th>Source</th>
              <th>Proof</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="note">
                  Nothing logged yet.
                </td>
              </tr>
            )}
            {rows.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows can share a time and a memo is not always there
              <tr key={i} data-kind={r.kind}>
                <td className="num" style={{ color: "var(--muted)" }}>
                  {mdhm(r.at)}
                </td>
                <td>
                  <span className={`pill ${KIND_INFO[r.kind].pill}`}>{KIND_INFO[r.kind].name}</span>
                </td>
                <td>{r.what}</td>
                <td className="num r" style={{ fontWeight: r.score ? 700 : 500, color: scoreColor(r) }}>
                  <span className={r.score ? "" : "ns"}>{scoreText(r)}</span>
                </td>
                <td>{r.source && <Tag source={r.source} stamp={ledger.stamp} />}</td>
                <td>
                  <span className="proof">
                    {r.tx && <ProofLink url={r.explorer} label="Explorer" />}
                    {r.memo && (
                      <ProofLink
                        url={r.memo.explorer}
                        label={`Memo #${r.memo.seq}${r.memo.unconfirmed ? " · unconfirmed" : ""}`}
                        unconfirmed={r.memo.unconfirmed === true}
                      />
                    )}
                    {!r.tx && !r.memo && (
                      <span className="dim" title="No transaction or Memo found for this row">
                        —
                      </span>
                    )}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ProofLink({ url, label, unconfirmed = false }: { url: string | null; label: string; unconfirmed?: boolean }) {
  if (!url)
    return (
      <span className="link off" title="Nothing on devnet to open yet: demo data, or a Memo kept off-chain">
        {label}
      </span>
    );
  return (
    <a
      className={unconfirmed ? "link unconfirmed" : "link"}
      href={url}
      target="_blank"
      rel="noreferrer"
      title={unconfirmed ? UNCONFIRMED : undefined}
    >
      {label}
      <Icon.ext />
    </a>
  );
}
