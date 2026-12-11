import type {
  AgentScores,
  Breakdown,
  HedgeDay,
  HedgeSummary,
  Job,
  LvrDay,
  MeetingSummary,
  MemoRef,
  RangeHistory,
  ScoredResult,
  Source,
  Stamp,
  Stamped,
  Tier,
  TierChange,
  TrackRecord,
  ValueSeries,
  VaultView,
} from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import { usdTone } from "./format.ts";
import { LST_DEMO, type LstFigures } from "./lst.ts";
import { choiceWords } from "./position.ts";

/**
 * The Track record screen's data: what the agent API's TrackRecord carries (scored results, tier changes, the Memo
 * log) plus the parts it doesn't carry yet (value against the baselines, the P&L breakdown, range history, LVR,
 * paper hedge P&L, per-agent scores). Those are null for a real vault and the screen shows "—"; the SOL/USDC demo
 * fills them from the design's numbers (provider "demo").
 *
 * Every total on the screen is worked out here from the rows it adds up, so a headline can't disagree with its lines.
 */

export const JOB_ORDER: readonly Job[] = ["lp", "hedge", "rebalance", "lst"];

/** The jobs a vault's record scores: LST only in a SOL vault (JUP has no liquid staking token). */
export function scoredJobs(base: string): readonly Job[] {
  return JOB_ORDER.filter((j) => j !== "lst" || base === "SOL");
}

export const JOB_INFO: Record<Job, { name: string; color: string; pill: string; baseline: string; paper: boolean }> = {
  lp: { name: "LP range", color: "var(--ember)", pill: "ember", baseline: "vs. just holding", paper: false },
  rebalance: { name: "Rebalance", color: "var(--mint)", pill: "mint", baseline: "vs. not rebalancing", paper: false },
  hedge: { name: "LP hedge", color: "var(--amber)", pill: "amber", baseline: "vs. unhedged LP", paper: true },
  lst: { name: "LST", color: "var(--sky)", pill: "sky", baseline: "vs. just holding SOL", paper: false },
};

export type RowKind = Job | "tier";

export interface LogRow {
  at: string;
  kind: RowKind;
  what: string;
  /**
   * The scored result: a share of vault value for LP and Rebalance, the swing change for the hedge, SOL for LST.
   * Null when the row isn't scored (`unscored` says why) or has no result (a tier change, a re-size).
   */
  score: { value: number; unit: "share" | "swing" | "sol" } | null;
  unscored: "held" | "failed" | "pending" | "forced" | null;
  source: Source | null;
  /** Explorer link of the transaction, or null (simulated, paper, or a demo row). */
  explorer: string | null;
  /** Whether a transaction stands behind the row (an Explorer link, off while it is demo data). */
  tx: boolean;
  memo: MemoRef | null;
}

// The history shapes are the agent's (TrackRecord.ledger, DES-965); the demo fills the same ones.
export type { AgentScores, Breakdown, HedgeDay, LvrDay, RangeHistory, ValueSeries } from "./api-types.ts";

/** The Track record sections whose data comes stamped with its own source and provider. */
export type LedgerSection = "startUsd" | "series" | "breakdown" | "hedge" | "range" | "lvr" | "hedgePnl" | "agents";

/** Each section's tag: where its numbers came from. A section without one uses the screen's default tag. */
export type LedgerTags = Partial<Record<LedgerSection, { source: Source; stamp: Stamp }>>;

export interface LedgerView {
  stamp: Stamp;
  /** The pool's base token the "sol" figures count in: SOL, or JUP in a JUP/USDC vault (the agent's `pair`). */
  base: string;
  /** Places a price shows with: 2 for SOL, 4 for JUP (the pool's `priceDecimals`). */
  priceDecimals: number;
  /** Per-section tags from the agent; empty for the demo (the screen's defaults are the design's). */
  tags: LedgerTags;
  startedAt: string;
  /** Scored results, oldest first. */
  results: ScoredResult[];
  tierChanges: TierChange[];
  tiers: Record<Job, { tier: Tier; cap: Tier }>;
  log: LogRow[];
  /** Vault value at the start, USD. */
  startUsd: number | null;
  series: ValueSeries | null;
  breakdown: Breakdown | null;
  /** Hedge (paper): swing cut over the period and the max drawdown without and with it. */
  hedge: HedgeSummary | null;
  range: RangeHistory | null;
  lvr: LvrDay[] | null;
  hedgePnl: HedgeDay[] | null;
  agents: AgentScores | null;
  lst: LstFigures | null;
  /** The vault program's explorer link (the log's chip). */
  programExplorer: string | null;
}

// ------------------------------------------------------------------------------------------------- arithmetic

/** How a rehearsal's forced choice reads everywhere on screen (the agent's FORCED_REASON, capitalised). */
export const FORCED_TEXT = "Forced (rehearsal)";

/** A span for a card title: "7 days", "38 hours", "12 min" (a new vault's history is minutes long). */
export function spanText(days: number): string {
  const hours = days * 24;
  if (hours >= 48) return `${Math.round(days)} days`;
  if (hours >= 2) return `${Math.round(hours)} hours`;
  return `${Math.max(1, Math.round(hours * 60))} min`;
}

export interface AxisTick {
  /** Place along the series, 0 (start) to 1 (now). */
  at: number;
  label: string;
}

const TICK_MINUTES = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720];

/**
 * X-axis labels for the vault-vs-holding chart, in UTC like the rest of the page. Two days or more: one
 * date per day. Shorter (a new vault): the start date, then clock times on round steps, at most six,
 * midnight as the new date, the last one marked UTC.
 */
export function axisTicks(start: string, days: number): AxisTick[] {
  const t0 = Date.parse(start);
  if (days * 24 >= 48)
    return Array.from({ length: Math.floor(days) + 1 }, (_, d) => ({
      at: d / days,
      label: new Date(t0 + d * 86_400_000).toISOString().slice(5, 10),
    }));
  const span = days * 86_400_000;
  const ticks: AxisTick[] = [{ at: 0, label: new Date(t0).toISOString().slice(5, 10) }];
  if (span <= 0) return ticks;
  const minutes = TICK_MINUTES.find((m) => span / (m * 60_000) <= 6) ?? 720;
  const step = minutes * 60_000;
  const times: number[] = [];
  // Skip a round time too close to the start label so the two don't overlap.
  for (let t = Math.ceil((t0 + span * 0.08) / step) * step; t <= t0 + span; t += step) times.push(t);
  times.forEach((t, i) => {
    const iso = new Date(t).toISOString();
    // Midnight shows the new date instead of 00:00.
    const clock = iso.slice(11, 16) === "00:00" ? iso.slice(5, 10) : iso.slice(11, 16);
    ticks.push({ at: (t - t0) / span, label: i === times.length - 1 ? `${clock} UTC` : clock });
  });
  return ticks;
}

/**
 * The LVR card's y axis: from $0 to `top`, a grid line every `step`. A day of a quarter dollar or more keeps the
 * quarter-dollar grid up from $1; a small vault's days (under a quarter) get a round step to their size instead, so a
 * $0.0004 day is a bar and not a line on the floor (DES-1041).
 */
export function lvrAxis(values: readonly number[]): { top: number; step: number; grid: number[] } {
  const max = Math.max(0, ...values.filter(Number.isFinite));
  let top = Math.max(1, Math.ceil(max * 4) / 4);
  let step = 0.25;
  if (max > 0 && max < 0.25) {
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    step = ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
    top = Math.ceil(max / step - 1e-9) * step;
  }
  const grid = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => Number((i * step).toPrecision(12)));
  return { top: grid[grid.length - 1] ?? top, step, grid };
}

/** The gap to just holding that the breakdown explains: everything but the paper hedge. */
/**
 * A price chart's y axis: a margin of 15% of the span on each side, grid lines at a round step (1, 2 or 5 × a power of
 * ten, about four of them), whatever the price level: SOL near 60 and JUP near 0.20 both get a readable band.
 */
export function priceAxis(values: readonly number[]): { lo: number; hi: number; grid: number[]; step: number } {
  const finite = values.filter(Number.isFinite);
  const min = finite.length ? Math.min(...finite) : 0;
  const max = finite.length ? Math.max(...finite) : 1;
  const span = max - min || Math.abs(max) * 0.02 || 1;
  const raw = (span * 1.3) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const lo = Math.floor((min - span * 0.15) / step) * step;
  const hi = Math.ceil((max + span * 0.15) / step) * step;
  const grid: number[] = [];
  for (let i = 0; lo + i * step <= hi + step / 1e6; i++) grid.push(Number((lo + i * step).toPrecision(12)));
  return { lo, hi, grid, step };
}

export function breakdownTotal(b: Breakdown): number {
  return b.fees + b.lvr + b.rebalance + b.lstYield + b.costs + (b.other ?? 0);
}

/**
 * The breakdown's cells as Track record shows them: name, dollars, where the figure comes from. JitoSOL yield is
 * always there on a SOL vault and on a JUP vault only when it has some; Other only when it isn't zero. "Some" means
 * any amount `signedUsd` can write, so a part under a cent still shows and the cells add up to the total (DES-1041).
 */
export function breakdownCells(b: Breakdown, base: string): [string, number, Source][] {
  const other = b.other ?? 0;
  return [
    ["Fees", b.fees, "devnet"],
    ["LVR · price drift", b.lvr, "mainnet-data"],
    ["Rebalance", b.rebalance, "devnet"],
    ...(base === "SOL" || usdTone(b.lstYield) !== "zero"
      ? [["JitoSOL yield", b.lstYield, "devnet"] as [string, number, Source]]
      : []),
    ["Swap and tx costs", b.costs, "devnet"],
    // The left-over when it came out as a gain (short-stretch price noise, a deposit).
    ...(usdTone(other) !== "zero" ? [["Other", other, "devnet"] as [string, number, Source]] : []),
  ];
}

export function hedgeNet(d: HedgeDay): number {
  return d.price + d.funding + d.cost;
}

/** The paper hedge's net over the days shown: the breakdown's "LP hedge" cell, the hedge card's "net". */
export function hedgeTotal(days: readonly HedgeDay[]): number {
  return days.reduce((a, d) => a + hedgeNet(d), 0);
}

/** Value against the start, as a share, for the vault and each baseline at point `i`. */
export function baselineAt(s: ValueSeries, i: number): { vault: number; hold: number; sol: number; usdc: number } {
  const p0 = s.price[0] ?? 1;
  const r = (s.price[i] ?? p0) / p0 - 1;
  const v0 = s.vaultUsd[0] ?? 1;
  return { vault: (s.vaultUsd[i] ?? v0) / v0 - 1, hold: s.startSolShare * r, sol: r, usdc: 0 };
}

/** A USD change re-counted in SOL at point `i`: how much more (or less) SOL it is worth than at the start. */
export function inSol(s: ValueSeries, i: number, usdChange: number): number {
  const p0 = s.price[0] ?? 1;
  return (1 + usdChange) / ((s.price[i] ?? p0) / p0) - 1;
}

export function scoredCounts(results: readonly ScoredResult[]): Record<Job, { scored: number; beat: number }> {
  const out = {
    lp: { scored: 0, beat: 0 },
    rebalance: { scored: 0, beat: 0 },
    hedge: { scored: 0, beat: 0 },
    lst: { scored: 0, beat: 0 },
  };
  for (const r of results) {
    out[r.job].scored += 1;
    if (r.vsBaseline > 0) out[r.job].beat += 1;
  }
  return out;
}

/** The job's last `n` scored results, oldest first: true = beat its baseline. */
export function lastBeats(results: readonly ScoredResult[], job: Job, n = 5): boolean[] {
  return results
    .filter((r) => r.job === job)
    .slice(-n)
    .map((r) => r.vsBaseline > 0);
}

/** LST results add up in SOL, from the log rows that carry them. */
export function lstTotalSol(log: readonly LogRow[]): number {
  return log.reduce((a, r) => (r.kind === "lst" && r.score?.unit === "sol" ? a + r.score.value : a), 0);
}

/** Each job's tier from the start through its changes, as steps in days from `start` (for the tier chart). */
export function tierSteps(
  changes: readonly TierChange[],
  start: string,
  /** The tiers now: a job with no change on record stays at its current tier. */
  now?: Record<Job, { tier: Tier }>,
): Record<Job, { d: number; tier: Tier; by: "start" | "results" | "owner"; text: string }[]> {
  const t0 = Date.parse(start);
  const out = {} as Record<Job, { d: number; tier: Tier; by: "start" | "results" | "owner"; text: string }[]>;
  for (const job of JOB_ORDER) {
    const mine = changes.filter((c) => c.job === job).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const first = mine[0]?.from ?? now?.[job].tier ?? 0;
    out[job] = [
      { d: 0, tier: first, by: "start", text: `${JOB_INFO[job].name} started at Tier ${first}` },
      ...mine.map((c) => ({
        d: (Date.parse(c.at) - t0) / 86_400_000,
        tier: c.to,
        by: c.by,
        text: `${JOB_INFO[job].name} · ${c.reason}`,
      })),
    ];
  }
  return out;
}

export function filterLog(log: readonly LogRow[], f: RowKind | "all"): LogRow[] {
  return f === "all" ? [...log] : log.filter((r) => r.kind === f);
}

export function scoreText(r: LogRow): string {
  if (r.score) {
    const v = r.score.value;
    const sign = v > 0 ? "+" : v < 0 ? "−" : "";
    if (r.score.unit === "sol") return `${sign}${Math.abs(v).toFixed(4)} SOL`;
    if (r.score.unit === "swing") return `swing ${sign}${Math.round(Math.abs(v) * 100)}%`;
    return `${sign}${(Math.abs(v) * 100).toFixed(2)}%`;
  }
  if (r.unscored === "forced") return `${FORCED_TEXT} · not scored`;
  if (r.unscored === "held") return "Held · not scored";
  if (r.unscored === "pending") return "Scored when unstaked";
  if (r.unscored === "failed") return "Nothing moved · not scored";
  return "—";
}

/** The log as CSV rows (header first), the way the table shows them. */
export function logCsv(rows: readonly LogRow[]): string[][] {
  return [
    ["Time", "Job", "What", "vs. baseline", "Source", "Memo"],
    ...rows.map((r) => [
      r.at,
      r.kind === "tier" ? "Tier change" : JOB_INFO[r.kind].name,
      r.what,
      scoreText(r),
      r.source === "devnet"
        ? "Devnet"
        : r.source === "paper"
          ? "Paper"
          : r.source === "mainnet-data"
            ? "Mainnet data"
            : "",
      r.memo ? `#${r.memo.seq}${r.memo.unconfirmed ? " (unconfirmed)" : ""}` : "",
    ]),
  ];
}

// ------------------------------------------------------------------------------------------------ from the API

/**
 * A real vault: what the agent's TrackRecord and VaultView carry; the rest stays null ("—"). Each scored result is
 * linked to its meeting's Memo through the vault's meetings. A result carries no transaction signature, so its row
 * shows the Memo link only.
 */
export function ledgerFromRecord(
  record: TrackRecord,
  view: VaultView,
  meetings: readonly MeetingSummary[] = [],
): LedgerView {
  const results = [...record.results].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const changes = [...record.tierChanges].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const times = [
    ...results.map((r) => r.at),
    ...changes.map((c) => c.at),
    ...record.memos.map((m) => m.at),
    ...meetings.map((m) => m.endedAt),
  ];
  const startedAt = times.sort()[0] ?? new Date().toISOString();
  const memoOf = new Map(record.memos.map((m) => [m.seq, m]));
  const meetingOf = new Map(meetings.map((m) => [m.id, m]));
  const log: LogRow[] = [
    ...results.map(
      (r): LogRow => ({
        at: r.at,
        kind: r.job,
        what: `${JOB_INFO[r.job].name} · scored from council #${meetingOf.get(r.meeting)?.number ?? r.meeting.replace(/^.*-m/, "")}`,
        score: { value: r.vsBaseline, unit: "share" },
        unscored: null,
        source: r.source,
        explorer: null,
        tx: false,
        memo: meetingOf.get(r.meeting)?.memo ?? null,
      }),
    ),
    // Holds, stops and a rehearsal's forced moves are logged, not scored: one row per such job line.
    ...meetings.flatMap((m) =>
      m.lines
        .filter((l) => l.forced || l.status === "held" || l.status === "blocked" || l.status === "failed")
        .map(
          (l): LogRow => ({
            at: m.endedAt,
            kind: l.job,
            what: `${JOB_INFO[l.job].name} · ${l.choice === "hold" ? "" : `${choiceWords(l.choice)} `}${l.status.replace(/-/g, " ")} · council #${m.number}`,
            score: null,
            unscored: l.forced ? "forced" : l.status === "held" ? "held" : "failed",
            source: null,
            explorer: null,
            tx: false,
            memo: m.memo,
          }),
        ),
    ),
    ...changes.map(
      (c): LogRow => ({
        at: c.at,
        kind: "tier",
        what: `${JOB_INFO[c.job].name} Tier ${c.from} → ${c.to} · ${c.by === "owner" ? "you" : "by results"}`,
        score: null,
        unscored: null,
        source: null,
        // The owner's own signed set_tier (DES-1038): its transaction beside our Memo.
        explorer: c.tx?.explorer ?? null,
        tx: Boolean(c.tx?.explorer),
        memo: c.memo ? (memoOf.get(c.memo.seq) ?? c.memo) : null,
      }),
    ),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const demo = view.reference.provider === "demo";
  // The history sections: each with its own tag, null (shown as "—") until the agent's history can fill it.
  const l = record.ledger;
  const tags: LedgerTags = {};
  const take = <T>(key: LedgerSection, field: Stamped<T> | undefined): T | null => {
    if (!field) return null;
    tags[key] = { source: field.source, stamp: { provider: field.provider, fetchedAt: field.fetchedAt } };
    return field.data;
  };
  return {
    stamp: demo ? DEMO_STAMP : { provider: "solana", fetchedAt: new Date().toISOString() },
    base: view.pair?.base ?? "SOL",
    priceDecimals: view.price > 0 && view.price < 1 ? 4 : 2,
    startedAt,
    results,
    tierChanges: changes,
    tiers: {
      lp: { tier: view.tiers.lp.tier, cap: view.tiers.lp.cap },
      rebalance: { tier: view.tiers.rebalance.tier, cap: view.tiers.rebalance.cap },
      hedge: { tier: view.tiers.hedge.tier, cap: view.tiers.hedge.cap },
      lst: { tier: view.tiers.lst.tier, cap: view.tiers.lst.cap },
    },
    log,
    tags,
    startUsd: take("startUsd", l?.startUsd) ?? (view.depositUsd || null),
    series: take("series", l?.series),
    breakdown: take("breakdown", l?.breakdown),
    hedge: take("hedge", l?.hedge),
    range: take("range", l?.range),
    lvr: take("lvr", l?.lvr),
    hedgePnl: take("hedgePnl", l?.hedgePnl),
    agents: take("agents", l?.agents),
    lst: null,
    programExplorer: `https://explorer.solana.com/address/${view.program}?cluster=devnet`,
  };
}

// -------------------------------------------------------------------------------------------------------- demo

const D0 = "2026-12-02T00:00:00.000Z";
const at = (days: number) => new Date(Date.parse(D0) + days * 86_400_000).toISOString();
const atHM = (md: string, hm: string) => `2026-${md}T${hm}:00.000Z`;
const memo = (seq: number): MemoRef => ({ seq, signature: null, explorer: null, hash: "", at: D0 });

/** The design's SOL path over the week (12-02 00:00 → 12-08 14:00), smoothed between anchors with a small wiggle. */
const ANCHORS: [number, number][] = [
  [0, 149.25],
  [0.8, 148.4],
  [1.5, 147.0],
  [2.3, 145.2],
  [3.0, 143.1],
  [3.8, 141.0],
  [4.5, 140.2],
  [5, 139.5],
  [5.25, 138.2],
  [5.5, 137.4],
  [5.75, 138.0],
  [5 + 22 / 24, 137.0],
  [5 + 28 / 24, 137.8],
  [5 + 32 / 24, 139.6],
  [5 + 33 / 24, 141.0],
  [5 + 35 / 24, 142.6],
  [5 + 36 / 24, 141.4],
  [5 + 37 / 24, 143.3],
  [5 + 38 / 24, 142.38],
];
const DEND = 5 + 38 / 24;

export function demoPrice(d: number): number {
  const i = ANCHORS.findIndex((a) => a[0] >= d);
  if (i <= 0) return ANCHORS[0]?.[1] ?? 0;
  const [d0, p0] = ANCHORS[i - 1] as [number, number];
  const [d1, p1] = ANCHORS[i] as [number, number];
  const u = (d - d0) / (d1 - d0);
  const s = u * u * (3 - 2 * u);
  const wiggle = (0.35 * Math.sin(d * 17) + 0.25 * Math.sin(d * 41)) * Math.min(1, (DEND - d) * 3) * (d < 5 ? 1 : 0.4);
  return p0 + (p1 - p0) * s + wiggle;
}

const DEMO_START_USD = 1000;

/** Fees, LVR, rebalance, JitoSOL yield and costs (design numbers): they add up to the gap to just holding. */
const DEMO_BREAKDOWN: Breakdown = { fees: 22.1, lvr: -5.0, rebalance: 2.1, lstYield: 0.3, costs: -3.15 };

function demoSeries(): ValueSeries {
  const n = 160;
  const gap = breakdownTotal(DEMO_BREAKDOWN) / DEMO_START_USD;
  const price: number[] = [];
  const vaultUsd: number[] = [];
  const p0 = demoPrice(0);
  for (let i = 0; i <= n; i++) {
    const d = (i / n) * DEND;
    const p = demoPrice(d);
    price.push(p);
    // Just holding the 50/50 start mix, plus the gap growing over the week; it ends exactly at the breakdown's total.
    const hold = 0.5 * (p / p0 - 1);
    const t = d / DEND;
    vaultUsd.push(DEMO_START_USD * (1 + hold + gap * t ** 0.9 + 0.0012 * Math.sin(d * 2.7) * (1 - t)));
  }
  return { start: D0, days: DEND, price, vaultUsd, startSolShare: 0.5 };
}

function results(job: Job, values: number[], fromDay: number, toDay: number): ScoredResult[] {
  return values.map((v, i) => ({
    vault: "sol-usdc",
    meeting: `demo-${job}-${i + 1}`,
    job,
    vsBaseline: v,
    source: job === "hedge" ? "paper" : "devnet",
    at: at(fromDay + ((toDay - fromDay) * (i + 1)) / (values.length + 1)),
  }));
}

/**
 * 41 scored calls: LP 24 (18 beat), Rebalance 8 (6), Hedge 6 (5), LST 3 (3) — 32 beat, as SPEC. Each job's last
 * results are the log's rows (LP #208 +0.09%, #210 −0.21%, #214 +0.31%; Rebalance #209; hedge #213; LST unstakes).
 */
function demoResults(): ScoredResult[] {
  const lp = [
    0.002, -0.001, 0.003, 0.001, -0.002, 0.002, 0.001, 0.004, -0.001, 0.002, 0.001, 0.003, -0.003, 0.002, 0.001, 0.002,
    0.001, -0.001, 0.002, 0.002, 0.0011, 0.0009, -0.0021, 0.0031,
  ];
  const rb = [0.0003, 0.0004, -0.0003, 0.0005, 0.0003, -0.0002, 0.0004, 0.0007];
  const hg = [-0.19, -0.12, -0.17, -0.21, 0.03, -0.23];
  // Hedge: a cut in swing beats the unhedged LP, so the result is the cut (positive = better).
  const lst = [0.0011, 0.0008, 0.0002];
  return [
    ...results("lp", lp, 0.2, 6.5),
    ...results("rebalance", rb, 1, 6.4),
    ...results(
      "hedge",
      hg.map((s) => -s),
      2,
      6.5,
    ),
    ...results("lst", lst, 2.5, 5.7),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function tierChange(
  job: Job,
  days: number,
  from: Tier,
  to: Tier,
  by: "results" | "owner",
  reason: string,
  seq: number,
): TierChange {
  return {
    id: `demo-tier-${seq}`,
    vault: "sol-usdc",
    job,
    from,
    to,
    by,
    reason,
    results: [],
    at: at(days),
    memo: memo(seq),
  };
}

const DEMO_TIERS: TierChange[] = [
  tierChange("lp", 1.2, 0, 1, "results", "4 of 5 beat holding → Tier 1", 120),
  tierChange("lp", 3.0, 1, 2, "results", "4 of 5 beat holding → Tier 2", 141),
  tierChange("lp", 4.5, 2, 1, "owner", "you lowered to Tier 1 in chat", 160),
  tierChange("lst", 4.58, 0, 2, "owner", "you signed Tier 0 → 2 in Phantom", 164),
  tierChange("rebalance", 2.5, 0, 1, "results", "4 of 5 beat not rebalancing → Tier 1", 133),
  tierChange("lp", 5.56, 1, 2, "owner", "you signed Tier 2 in Phantom", 188),
  tierChange("hedge", 6.5, 0, 1, "results", "4 of 5 cut the swing after funding → Tier 1", 212),
];

type DemoRow = Omit<LogRow, "explorer" | "memo" | "unscored" | "score" | "source" | "tx"> &
  Partial<Pick<LogRow, "unscored" | "score" | "source" | "tx">> & { seq: number };

function row(r: DemoRow): LogRow {
  return {
    at: r.at,
    kind: r.kind,
    what: r.what,
    score: r.score ?? null,
    unscored: r.unscored ?? null,
    source: r.source ?? null,
    explorer: null,
    tx: r.tx ?? false,
    memo: memo(r.seq),
  };
}

/** The design's log, plus the two earlier LST unstakes so the LST rows add up to the LST card (+0.0021 SOL). */
const DEMO_LOG: LogRow[] = [
  row({
    at: atHM("12-08", "13:00"),
    kind: "lst",
    what: "Staked 0.5706 idle SOL → 0.5333 JitoSOL · left over from the range move",
    unscored: "pending",
    source: "devnet",
    tx: true,
    seq: 217,
  }),
  row({
    at: atHM("12-08", "13:00"),
    kind: "lp",
    what: "Moved range 136.20–149.10 → 138.10–151.20",
    score: { value: 0.0031, unit: "share" },
    source: "devnet",
    tx: true,
    seq: 214,
  }),
  row({
    at: atHM("12-08", "13:00"),
    kind: "hedge",
    what: "Re-sized after range move · 0.78 → 0.88 SOL · 25% of LP delta",
    source: "paper",
    seq: 215,
  }),
  row({
    at: atHM("12-08", "12:00"),
    kind: "hedge",
    what: "Paper short 0.78 SOL kept · 25% of LP delta",
    score: { value: -0.23, unit: "swing" },
    source: "paper",
    seq: 213,
  }),
  row({ at: atHM("12-08", "12:00"), kind: "tier", what: "LP hedge Tier 0 → 1 · by results", seq: 212 }),
  row({
    at: atHM("12-08", "11:30"),
    kind: "rebalance",
    what: "Held · 57/43 vs 50/50, gain under 2× cost",
    unscored: "held",
    seq: 211,
  }),
  row({
    at: atHM("12-08", "11:00"),
    kind: "lp",
    what: "Moved range · SOL fell back right after",
    score: { value: -0.0021, unit: "share" },
    source: "devnet",
    tx: true,
    seq: 210,
  }),
  row({
    at: atHM("12-08", "10:00"),
    kind: "rebalance",
    what: "Swapped 0.42 SOL → USDC · back to 50/50",
    score: { value: 0.0007, unit: "share" },
    source: "devnet",
    tx: true,
    seq: 209,
  }),
  row({
    at: atHM("12-08", "09:00"),
    kind: "lp",
    what: "Moved range up 0.8%",
    score: { value: 0.0009, unit: "share" },
    source: "devnet",
    tx: true,
    seq: 208,
  }),
  row({
    at: atHM("12-08", "08:00"),
    kind: "lp",
    what: "Blocked · pool 2.6% off CoinGecko reference",
    unscored: "held",
    seq: 207,
  }),
  row({
    at: atHM("12-07", "22:00"),
    kind: "lp",
    what: "Move rejected by program · CooldownActive",
    unscored: "failed",
    source: "devnet",
    tx: true,
    seq: 201,
  }),
  row({
    at: atHM("12-07", "18:00"),
    kind: "lst",
    what: "Unstaked 0.3100 JitoSOL → 0.3317 SOL for an LP move · held 5.6 days",
    score: { value: 0.0002, unit: "sol" },
    source: "devnet",
    tx: true,
    seq: 196,
  }),
  row({ at: atHM("12-07", "13:30"), kind: "tier", what: "LP Tier 1 → 2 · you signed in Phantom", seq: 188 }),
  row({ at: atHM("12-06", "14:00"), kind: "tier", what: "LST Tier 0 → 2 · you signed in Phantom", seq: 164 }),
  row({ at: atHM("12-06", "12:00"), kind: "tier", what: "LP Tier 2 → 1 · you, in chat", seq: 160 }),
  row({
    at: atHM("12-05", "16:00"),
    kind: "lst",
    what: "Unstaked 0.2400 JitoSOL → 0.2569 SOL for an LP move · held 6.1 days",
    score: { value: 0.0008, unit: "sol" },
    source: "devnet",
    tx: true,
    seq: 150,
  }),
  row({
    at: atHM("12-04", "20:00"),
    kind: "lst",
    what: "Unstaked 0.4100 JitoSOL → 0.4388 SOL for a rebalance · held 7.0 days",
    score: { value: 0.0011, unit: "sol" },
    source: "devnet",
    tx: true,
    seq: 139,
  }),
];

const DEMO_RANGE: RangeHistory = {
  start: "2026-12-07T00:00:00.000Z",
  hours: 38,
  price: Array.from({ length: 191 }, (_, i) => demoPrice(5 + (i / 190) * (38 / 24))),
  ranges: [
    { h: 0, lower: 134.0, upper: 146.9, memo: null },
    { h: 33, lower: 135.1, upper: 148.1, memo: 208 },
    { h: 35, lower: 136.2, upper: 149.1, memo: 210 },
    { h: 37, lower: 138.1, upper: 151.2, memo: 214 },
  ],
  events: [
    { h: 22, kind: "failed", memo: 201, text: "Rejected · cooldown" },
    { h: 32, kind: "held", memo: 207, text: "Held · stale reference" },
  ],
  shorts: [
    { h: 0, sol: 0.5, shadow: true },
    { h: 36, sol: 0.78, shadow: false },
    { h: 37, sol: 0.88, shadow: false },
  ],
};

const DEMO_LVR: LvrDay[] = [
  { day: "12-02", expected: 0.58, realized: 0.61 },
  { day: "12-03", expected: 0.66, realized: 0.59 },
  { day: "12-04", expected: 0.71, realized: 0.83 },
  { day: "12-05", expected: 0.62, realized: 0.65 },
  { day: "12-06", expected: 0.8, realized: 0.77 },
  { day: "12-07", expected: 0.69, realized: 0.74 },
  { day: "12-08", expected: 0.74, realized: 0.81 },
];

const DEMO_HEDGE: HedgeDay[] = [
  { day: "12-08", shortSol: 0.88, price: -0.92, funding: 0.12, cost: -0.04, swing: -0.23 },
  { day: "12-07", shortSol: 0.5, price: 1.31, funding: 0.07, cost: -0.03, swing: -0.17 },
  { day: "12-06", shortSol: 0.5, price: -0.48, funding: 0.05, cost: -0.03, swing: -0.12 },
  { day: "12-05", shortSol: 0.5, price: 0.22, funding: -0.02, cost: -0.03, swing: 0.03 },
  { day: "12-04", shortSol: 0.5, price: 0.74, funding: 0.06, cost: -0.03, swing: -0.19 },
];

export function demoLedger(): LedgerView {
  return {
    stamp: DEMO_STAMP,
    base: "SOL",
    priceDecimals: 2,
    tags: {},
    startedAt: D0,
    results: demoResults(),
    tierChanges: DEMO_TIERS,
    tiers: {
      lp: { tier: 2, cap: 2 },
      rebalance: { tier: 1, cap: 2 },
      hedge: { tier: 1, cap: 1 },
      lst: { tier: 2, cap: 2 },
    },
    log: DEMO_LOG,
    startUsd: DEMO_START_USD,
    series: demoSeries(),
    breakdown: DEMO_BREAKDOWN,
    hedge: { swingCut: -0.18, ddFrom: 0.029, ddTo: 0.023 },
    range: DEMO_RANGE,
    lvr: DEMO_LVR,
    hedgePnl: DEMO_HEDGE,
    agents: { lumen: { said: 0.79, was: 0.74 }, nyx: { right: 4, of: 5, savedUsd: 3.4 } },
    lst: LST_DEMO,
    programExplorer: null,
  };
}
