/**
 * The Track record's history fields (TrackLedger), worked out from the vault snapshots each meeting keeps (the vault
 * as the meeting found it) and the vault's last read. Nothing here calls a tool: it only adds up what the meetings
 * saw, so it never disagrees with them.
 *
 * Between two snapshots the vault's gap to just holding (the start mix at the later price) changes; that change is
 * split into fees earned, JitoSOL yield, the scored rebalancing swaps, the cost of the moves sent, and what is left:
 * the LP's loss to arbitrage (LVR) and anything the snapshots cannot tell apart. LVR is always a loss, so a left-over
 * that comes out as a gain (price noise over a short stretch, the devnet pool against the mainnet path, a deposit) is
 * shown as `other` and LVR as 0. Per day the left-over loss is the realized side of the LVR chart (a day that came out
 * as a gain shows 0), so the two agree whenever every day is a loss.
 *
 * The owner's deposits and withdrawals (`flows`) are no gain or loss (DES-1029): the values are taken flow-free, the
 * start value grown by the vault's own return as `vsHoldOf` chains it, so the series' end gap is the position card's
 * vs. just holding, and USD read off the vault (fees, yield, costs) is counted at that flow-free size.
 *
 * Limits: a flow that cannot be valued shows as a jump in the gap (in `lvr` or `other`); fees counted before an
 * agent restart are lost (the fee total restarts, and a drop is counted as no fees); values between snapshots are
 * drawn as straight lines.
 */

import { hasRange, positionClosed, type VaultState } from "./ports.ts";
import type {
  Breakdown,
  HedgeDay,
  HedgeSummary,
  LvrDay,
  MeetingRecord,
  Provider,
  RangeHistory,
  ScoredResult,
  SignatureRequest,
  Source,
  Stamped,
  TrackLedger,
  ValueSeries,
} from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The value series' points at most (one an hour until then). */
const SERIES_POINTS = 400;
/** The range chart covers the last week at most, four price points an hour. */
const RANGE_HOURS = 7 * 24;
const RANGE_POINTS_PER_HOUR = 4;
/** Days shown in the LVR and hedge charts. */
const DAYS = 7;

interface Point {
  at: number;
  price: number;
  valueUsd: number;
  feesUsd: number;
  jitoSolInSol: number;
  solShare: number;
  range: { lower: number; upper: number };
  /** Out of the pool (DES-991): the position closed, `range` the last one. */
  out: boolean;
  provider: Provider;
  /** The meeting this snapshot is from; null for the vault's last read. */
  meeting: MeetingRecord | null;
  /**
   * `valueUsd` over what the vault held then: 1, or with the owner's flows taken out (DES-1029) the flow-free value
   * over the real one, so the USD read off the vault (fees, yield, costs) is counted at the flow-free size.
   */
  scale: number;
}

/** One stretch between two snapshots, and what its gap change is made of (USD). */
interface Stretch {
  from: Point;
  to: Point;
  days: number;
  gap: number;
  fees: number;
  lstYield: number;
  costs: number;
  rebalance: number;
  lvr: number;
  /** The kept range's expected LVR over 24 h, USD. */
  lvr24hUsd: number;
  /** That expectation came from a meeting on the mainnet market replay (DES-1042), not today's market. */
  replay: boolean;
  /** The paper short over the stretch and its P&L. */
  shortSol: number;
  hedgePrice: number;
  hedgeFunding: number;
}

/** A signature request, as far as the range history needs it (an owner-signed forced move keeps its tag). */
type SignedRequest = Pick<SignatureRequest, "job" | "status" | "createdAt" | "signedAt" | "forced">;

export function trackLedger(
  meetings: readonly MeetingRecord[],
  results: readonly ScoredResult[],
  last: VaultState | null,
  requests: readonly SignedRequest[] = [],
  flows: readonly ValuedFlow[] | null = null,
): TrackLedger {
  const points = withoutFlows(pointsOf(meetings, last), flows);
  const empty: TrackLedger = {
    startUsd: null,
    series: null,
    breakdown: null,
    hedge: null,
    range: null,
    lvr: null,
    hedgePnl: null,
    agents: null,
  };
  const first = points[0];
  const end = points.at(-1);
  if (!first || !end) return empty;
  const stamp = <T>(data: T, source: Source, provider: Provider = end.provider): Stamped<T> => ({
    data,
    source,
    provider,
    fetchedAt: new Date(end.at).toISOString(),
  });
  const ledger: TrackLedger = { ...empty, startUsd: stamp(first.valueUsd, "devnet", first.provider) };
  if (points.length < 2) return ledger;

  const s0 = first.solShare;
  const hold = (p: Point) => first.valueUsd * (s0 * (p.price / first.price) + (1 - s0));
  const stretches = stretchesOf(points, results, hold);

  ledger.series = stamp(seriesOf(points, s0), "devnet");
  ledger.breakdown = stamp(breakdownOf(stretches), "devnet");
  const range = rangeOf(points, requests);
  ledger.range = range ? stamp(range, "devnet") : null;
  const lvr = lvrDays(stretches);
  ledger.lvr = lvr.length > 0 ? stamp(lvr, "devnet") : null;

  const hedged = stretches.some((s) => s.shortSol > 0);
  if (hedged) {
    const hedgeProvider = hedgeProviderOf(meetings) ?? end.provider;
    ledger.hedgePnl = stamp(hedgeDays(stretches), "paper", hedgeProvider);
    const summary = hedgeSummary(stretches);
    ledger.hedge = summary ? stamp(summary, "paper", hedgeProvider) : null;
  }
  return ledger;
}

/** A vault read this close to a deposit or withdrawal may or may not hold it (block times are whole seconds, nodes lag). */
export const FLOW_MARGIN_MS = 60_000;
/** Why there is no figure when that is only for lack of history (a new vault): no warning about it. */
export const NOT_TWO_POINTS = "fewer than two snapshots yet";

export type VsHold = { value: number; why: null } | { value: null; why: string };

/** An owner's deposit (+) or withdrawal (−), USD at its time; null when it cannot be valued. */
export type ValuedFlow = { at: string; usd: number | null };

/**
 * The vault against just holding its start mix, as a share of the start value: vault change − start SOL share × price
 * change, as at the end of the Track record's value series. Deposits and withdrawals (`flows`, USD at their time) are
 * no gain or loss here: the vault's change is chained from one point to the next with each flow taken out of the
 * point after it (a time-weighted return, Modified Dietz within a stretch). The Track record takes the flows out the
 * same way (`trackLedger`, DES-1029). A point within FLOW_MARGIN_MS of a flow is left out, since it may or may not
 * hold it.
 */
export function vsHoldOf(
  meetings: readonly MeetingRecord[],
  last: VaultState | null,
  flows: readonly ValuedFlow[] = [],
): VsHold {
  const flowAt = flows.map((f) => Date.parse(f.at));
  const points = pointsOf(meetings, last).filter((p) => clearOfFlows(p, flowAt));
  const first = points[0];
  const end = points.at(-1);
  if (!first || !end || points.length < 2) return { value: null, why: NOT_TWO_POINTS };
  let growth = 1;
  for (let i = 1; i < points.length; i++) {
    const factor = stretchGrowth(points[i - 1] as Point, points[i] as Point, flows, flowAt);
    if (typeof factor === "string") return { value: null, why: factor };
    growth *= factor;
  }
  const value = growth - 1 - first.solShare * (end.price / first.price - 1);
  return Number.isFinite(value) ? { value, why: null } : { value: null, why: "no finite figure" };
}

/** A point no flow lands near: it surely holds every flow before it and none after. */
function clearOfFlows(p: Point, flowAt: readonly number[]): boolean {
  return !flowAt.some((t) => Math.abs(p.at - t) < FLOW_MARGIN_MS);
}

/**
 * The vault's growth from `before` to `after` with the flows between them taken out (Modified Dietz: a flow counts in
 * the stretch's base for the share of the stretch it was in the vault, so a large deposit early in a stretch does not
 * make a small loss on it look large). A string says why it cannot be worked out.
 */
function stretchGrowth(
  before: Point,
  after: Point,
  flows: readonly ValuedFlow[],
  flowAt: readonly number[],
): number | string {
  let flowUsd = 0;
  let weighted = 0;
  for (const [j, flow] of flows.entries()) {
    const at = flowAt[j] as number;
    if (!(at > before.at && at <= after.at)) continue;
    if (flow.usd === null) return "a deposit or withdrawal it cannot value";
    flowUsd += flow.usd;
    weighted += flow.usd * ((after.at - at) / (after.at - before.at));
  }
  const base = before.valueUsd + weighted;
  const factor = (after.valueUsd - flowUsd + weighted) / base;
  if (!(base > 0 && factor > 0)) return "a deposit or withdrawal it cannot place between reads";
  return factor;
}

/**
 * Each point's value with the owner's deposits and withdrawals taken out (DES-1029): the first clear point's value
 * grown by the vault's own return, chained as in `vsHoldOf` over the points no flow lands near. A point a flow lands
 * near between two clear ones takes the gap to just holding in between theirs (by time), at its own price, so the
 * stretches around it add no gap the vault did not have. Points before the first clear one or after
 * the last are left out (null), as `vsHoldOf` leaves them out, so the record starts and ends where the card does. Null
 * when a flow cannot be valued or placed, or no point is clear.
 */
function flowFreeValues(points: readonly Point[], flows: readonly ValuedFlow[]): (number | null)[] | null {
  const flowAt = flows.map((f) => Date.parse(f.at));
  const clear = points.flatMap((p, i) => (clearOfFlows(p, flowAt) ? [i] : []));
  if (clear.length === 0) return null;
  const p0 = points[clear[0] as number] as Point;
  const start = p0.valueUsd;
  // Just holding the first clear point's mix, as `trackLedger` measures it.
  const hold = (p: Point) => start * (p0.solShare * (p.price / p0.price) + (1 - p0.solShare));
  const index = new Map<number, number>([[clear[0] as number, 1]]);
  for (let k = 1; k < clear.length; k++) {
    const a = clear[k - 1] as number;
    const b = clear[k] as number;
    const factor = stretchGrowth(points[a] as Point, points[b] as Point, flows, flowAt);
    if (typeof factor === "string") return null;
    index.set(b, (index.get(a) as number) * factor);
  }
  return points.map((p, i) => {
    const own = index.get(i);
    if (own !== undefined) return start * own;
    const before = clear.filter((c) => c < i).at(-1);
    const after = clear.find((c) => c > i);
    if (before === undefined || after === undefined) return null;
    const from = index.get(before) as number;
    const pa = points[before] as Point;
    const pb = points[after] as Point;
    const gapA = start * from - hold(pa);
    const gapB = start * (index.get(after) as number) - hold(pb);
    return hold(p) + gapA + (gapB - gapA) * ((p.at - pa.at) / (pb.at - pa.at));
  });
}

// ------------------------------------------------------------------------------------------------------ points

function pointsOf(meetings: readonly MeetingRecord[], last: VaultState | null): Point[] {
  const points: Point[] = [];
  for (const m of meetings) {
    const s = m.state;
    points.push({
      at: Date.parse(s.readAt),
      price: s.price,
      valueUsd: s.valueUsd,
      feesUsd: s.feesUsd ?? 0,
      jitoSolInSol: s.holdings.jitoSolInSol,
      solShare: solShareOf(s.holdings, s.price, s.valueUsd),
      range: { ...s.range },
      out: s.positionOpen === false,
      provider: s.provider ?? last?.provider ?? "solana",
      meeting: m,
      scale: 1,
    });
  }
  // The last read only extends the history: a view read older than the newest meeting (an RPC outage returns the last
  // good state) is left out, so it cannot land between meetings.
  const newest = points.reduce((a, p) => Math.max(a, p.at), Number.NEGATIVE_INFINITY);
  if (last && Date.parse(last.readAt) > newest) {
    points.push({
      at: Date.parse(last.readAt),
      price: last.price,
      valueUsd: last.valueUsd,
      feesUsd: last.feesUsd,
      jitoSolInSol: last.holdings.jitoSolInSol,
      solShare: solShareOf(last.holdings, last.price, last.valueUsd),
      range: { ...last.range },
      out: positionClosed(last),
      provider: last.provider,
      meeting: null,
      scale: 1,
    });
  }
  const usable = points
    .filter((p) => Number.isFinite(p.at) && p.price > 0 && p.valueUsd > 0)
    .sort((a, b) => a.at - b.at);
  // Two reads at the same moment: keep the meeting's (it carries the actions taken from it).
  return usable.filter((p, i) => i === 0 || p.at > (usable[i - 1] as Point).at);
}

/**
 * The points with the owner's deposits and withdrawals taken out of their value (DES-1029), so the value series and
 * the gap to just holding move only with what the vault did. Unchanged without flows, or when one cannot be valued or
 * placed (then a flow shows as a jump, as before).
 */
function withoutFlows(points: Point[], flows: readonly ValuedFlow[] | null): Point[] {
  if (!flows || flows.length === 0) return points;
  const values = flowFreeValues(points, flows);
  if (!values) return points;
  return points.flatMap((p, i) => {
    const valueUsd = values[i];
    return valueUsd == null ? [] : [{ ...p, valueUsd, scale: valueUsd / p.valueUsd }];
  });
}

function solShareOf(h: MeetingRecord["state"]["holdings"], price: number, valueUsd: number): number {
  if (valueUsd <= 0) return 0;
  const share = ((h.lpSol + h.idleSol + h.jitoSolInSol) * price) / valueUsd;
  return Math.min(1, Math.max(0, share));
}

// ---------------------------------------------------------------------------------------------------- stretches

function stretchesOf(points: Point[], results: readonly ScoredResult[], hold: (p: Point) => number): Stretch[] {
  const carried = carriedOf(points);
  const rebalance = rebalanceOf(points, results);
  const stretches: Stretch[] = [];
  let apy = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i] as Point;
    const to = points[i + 1] as Point;
    const m = from.meeting;
    const days = (to.at - from.at) / DAY;
    apy = factOf(m, "Staking yield, per year") ?? apy;
    const gap = to.valueUsd - hold(to) - (from.valueUsd - hold(from));
    // A fee total that drops restarted (an agent restart): those fees are not known, so none are counted.
    const fees = Math.max(0, to.feesUsd - from.feesUsd) * from.scale;
    const lstYield = from.jitoSolInSol * from.price * (apy > 0 ? Math.log1p(apy) / 365 : 0) * days * from.scale;
    let costs = 0;
    for (const d of m?.decisions ?? []) {
      if (d.outcome.status !== "executed" || d.outcome.source === "paper") continue;
      // A rebalancing swap's cost is inside its scored result.
      if (d.job === "lp" || d.job === "lst") costs -= (d.costUsd ?? 0) * from.scale;
    }
    const swaps = rebalance[i] ?? 0;
    const { shortSol, fundingDaily, lvr24hUsd, replay } = carried[i] as Carried;
    stretches.push({
      from,
      to,
      days,
      gap,
      fees,
      lstYield,
      costs,
      rebalance: swaps,
      lvr: gap - fees - lstYield - costs - swaps,
      lvr24hUsd: lvr24hUsd * from.scale,
      replay,
      shortSol,
      // The short's P&L at the flow-free size, as the rest of the stretch (the short itself is shown as it was).
      hedgePrice: -shortSol * (to.price - from.price) * from.scale,
      hedgeFunding: -shortSol * from.price * fundingDaily * days * from.scale,
    });
  }
  return stretches;
}

interface Carried {
  shortSol: number;
  fundingDaily: number;
  lvr24hUsd: number;
  replay: boolean;
}

/**
 * What holds from each snapshot on: the paper short, its funding and the kept range's expected LVR. A meeting that was
 * blocked (a tool outage, a failed token check) read none of them and changed nothing, so the last known ones carry on.
 */
function carriedOf(points: Point[]): Carried[] {
  let last: Carried = { shortSol: 0, fundingDaily: 0, lvr24hUsd: 0, replay: false };
  return points.map((p) => {
    const m = p.meeting;
    if (m && !wasBlocked(m)) {
      last = {
        shortSol: shortAfter(m),
        fundingDaily: factOf(m, "Funding against the short, per day") ?? last.fundingDaily,
        lvr24hUsd: m.state.lvr24hUsd ?? 0,
        replay: m.marketReplay !== undefined,
      };
    }
    return last;
  });
}

/**
 * Each scored rebalancing swap (USD against not swapping), spread over the stretches of its window by time: from its
 * meeting's snapshot to when it was scored, cut at the last read. Indexed by stretch.
 */
function rebalanceOf(points: Point[], results: readonly ScoredResult[]): number[] {
  const out = points.map(() => 0);
  const end = (points.at(-1) as Point).at;
  for (const r of results) {
    if (r.job !== "rebalance") continue;
    const k = points.findIndex((p) => p.meeting?.id === r.meeting);
    if (k < 0 || k + 1 >= points.length) continue;
    const from = (points[k] as Point).at;
    const usd = r.vsBaseline * (points[k] as Point).valueUsd;
    const until = Math.min(Date.parse(r.at), end);
    if (!(until > from)) {
      out[k] = (out[k] ?? 0) + usd;
      continue;
    }
    for (let i = k; i + 1 < points.length; i++) {
      const a = (points[i] as Point).at;
      const b = (points[i + 1] as Point).at;
      if (a >= until) break;
      out[i] = (out[i] ?? 0) + (usd * (Math.min(b, until) - a)) / (until - from);
    }
  }
  return out;
}

/** A meeting stopped before any job (a tool outage, the token check): every job's decision is blocked. */
function wasBlocked(m: MeetingRecord): boolean {
  return m.decisions.length > 0 && m.decisions.every((d) => d.outcome.status === "blocked");
}

function factOf(m: MeetingRecord | null, label: string): number | null {
  return m?.facts.find((f) => f.label === label)?.value ?? null;
}

/**
 * The paper short after the meeting: what it re-sized to, else what it found. A re-size the owner signs between
 * meetings shows from the next meeting on.
 */
function shortAfter(m: MeetingRecord): number {
  const d = m.decisions.find((x) => x.job === "hedge");
  if (d?.outcome.status === "executed" && d.choice.kind === "hedge_resize") return d.choice.toSol;
  return factOf(m, "Paper short now") ?? 0;
}

function hedgeProviderOf(meetings: readonly MeetingRecord[]): Provider | null {
  for (let i = meetings.length - 1; i >= 0; i--) {
    const fact = meetings[i]?.facts.find((f) => f.label === "Paper short now");
    if (fact) return fact.provider;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------------ fields

function seriesOf(points: Point[], startSolShare: number): ValueSeries {
  const first = points[0] as Point;
  const end = points.at(-1) as Point;
  const span = end.at - first.at;
  // At most one point an hour and SERIES_POINTS in all, evenly spaced by index so the count is exact.
  const n = Math.max(2, Math.min(SERIES_POINTS, Math.floor(span / HOUR) + 1));
  const times = Array.from({ length: n }, (_, i) => (i === n - 1 ? end.at : first.at + (span * i) / (n - 1)));
  return {
    start: new Date(first.at).toISOString(),
    days: span / DAY,
    price: times.map((t) => at(points, t, (p) => p.price)),
    vaultUsd: times.map((t) => at(points, t, (p) => p.valueUsd)),
    startSolShare,
  };
}

function breakdownOf(stretches: Stretch[]): Breakdown {
  const sum = (key: "fees" | "lvr" | "rebalance" | "lstYield" | "costs") => stretches.reduce((a, s) => a + s[key], 0);
  // LVR is a loss; a left-over that came out as a gain is not LVR but `other`. The parts still add up to the gap.
  const left = sum("lvr");
  const lvr = Math.min(0, left);
  return {
    fees: sum("fees"),
    lvr,
    rebalance: sum("rebalance"),
    lstYield: sum("lstYield"),
    costs: sum("costs"),
    other: left - lvr,
  };
}

/** The last week's ranges; null while the vault has never had one (a new vault before its first range). */
function rangeOf(points: Point[], requests: readonly SignedRequest[]): RangeHistory | null {
  // The owner-signed forced LP moves: each landed between the ask and the confirmed answer, so it tags the first owner
  // move seen in that span (one move per request). A request outside the window cannot match a move inside it.
  const forcedAsks = requests
    .filter((r) => r.job === "lp" && r.forced && r.status === "signed" && r.signedAt)
    .map((r) => ({ from: Date.parse(r.createdAt), to: Date.parse(r.signedAt as string) }))
    .sort((a, b) => a.from - b.from);
  const end = points.at(-1) as Point;
  const start = Math.max((points[0] as Point).at, end.at - RANGE_HOURS * HOUR);
  const hours = (end.at - start) / HOUR;
  const h = (t: number) => Math.min(hours, Math.max(0, (t - start) / HOUR));
  const count = Math.max(2, Math.ceil(hours * RANGE_POINTS_PER_HOUR) + 1);
  const price = Array.from({ length: count }, (_, i) =>
    at(points, start + ((end.at - start) * i) / (count - 1), (p) => p.price),
  );

  // The range in force at the start: the last snapshot at or before it.
  let startIndex = 0;
  for (let i = 0; i < points.length; i++) if ((points[i] as Point).at <= start) startIndex = i;
  // A snapshot with no range (0..0, before the first one) is not a range: it is never drawn.
  const openingPoint = points[startIndex] as Point;
  const opening = openingPoint.range;
  let current = hasRange(opening) ? opening : null;
  let currentOut = openingPoint.out;
  const ranges: RangeHistory["ranges"] = current
    ? [{ h: 0, lower: current.lower, upper: current.upper, memo: null, ...(currentOut ? { out: true as const } : {}) }]
    : [];
  for (let i = startIndex; i + 1 < points.length; i++) {
    const before = points[i] as Point;
    const after = points[i + 1] as Point;
    if (!hasRange(after.range) || (current && sameRange(after.range, current) && after.out === currentOut)) continue;
    // A move this agent sent: at its meeting's end, with its Memo. Otherwise (the owner signed one): when it was seen.
    const m = before.meeting;
    const move = m?.decisions.find((d) => d.job === "lp" && d.outcome.status === "executed");
    const moved = move !== undefined;
    // An owner's move: forced when it answers a forced request asked before the vault was seen in the new range.
    // The change happened after `before` and by `after`: it overlaps the span the forced move landed in.
    const ask = moved ? -1 : forcedAsks.findIndex((a) => a.from <= after.at && a.to > before.at);
    const ownerForced = ask >= 0;
    if (ownerForced) forcedAsks.splice(ask, 1);
    const entry: RangeHistory["ranges"][number] = {
      h: moved && m ? h(Date.parse(m.endedAt)) : h(after.at),
      lower: after.range.lower,
      upper: after.range.upper,
      memo: moved ? (m?.memo?.seq ?? null) : null,
      ...(move?.forced || ownerForced ? { forced: true as const } : {}),
      ...(after.out ? { out: true as const } : {}),
    };
    // A move that ended before the window shows as the range at its start, not a second entry at hour 0.
    if (entry.h === 0) ranges.splice(0, ranges.length, entry);
    else ranges.push(entry);
    current = after.range;
    currentOut = after.out;
  }

  const events: RangeHistory["events"] = [];
  const shorts: RangeHistory["shorts"] = [];
  for (const p of points) {
    const m = p.meeting;
    // A blocked meeting changed nothing (and read no hedge): the short carries on.
    if (!m || wasBlocked(m)) continue;
    const ended = Date.parse(m.endedAt);
    const hedge = m.decisions.find((d) => d.job === "hedge");
    const short = { h: h(ended), sol: shortAfter(m), shadow: (hedge?.tier ?? 0) === 0 };
    // The short in force at the start comes from the last meeting before it.
    if (ended <= start) shorts.splice(0, shorts.length, { ...short, h: 0 });
    else {
      const prev = shorts.at(-1);
      if (!prev || prev.sol !== short.sol || prev.shadow !== short.shadow) shorts.push(short);
    }
    if (ended < start || m.memo === null) continue;
    const lp = m.decisions.find((d) => d.job === "lp");
    if (!lp) continue;
    const o = lp.outcome;
    // Only a move (or a close, DES-991) that was on the table: a failed send, or one Nyx held.
    if (o.status === "failed" && (lp.choice.kind === "move_range" || lp.choice.kind === "close_range")) {
      events.push({ h: h(ended), kind: "failed", memo: m.memo.seq, text: line(`Failed · ${o.reason}`) });
    } else if (o.status === "held" && lp.nyx === "oppose") {
      events.push({ h: h(ended), kind: "held", memo: m.memo.seq, text: line(`Held by Nyx · ${o.reason}`) });
    }
  }
  if (ranges.length === 0) return null;
  return { start: new Date(start).toISOString(), hours, price, ranges, events, shorts };
}

function lvrDays(stretches: Stretch[]): LvrDay[] {
  const days = new Map<string, LvrDay>();
  for (const s of stretches) {
    for (const { key, share } of daysOf(s)) {
      const day = days.get(key) ?? { day: key, expected: 0, realized: 0 };
      day.expected += s.lvr24hUsd * s.days * share;
      if (s.replay && s.lvr24hUsd > 0) day.replayed = true;
      // The breakdown's lvr is a loss when negative; the chart shows a loss as a positive amount.
      day.realized -= s.lvr * share;
      days.set(key, day);
    }
  }
  // A day whose left-over came out as a gain lost nothing to arbitrage that the snapshots can show: 0, not a negative.
  for (const day of days.values()) day.realized = Math.max(0, day.realized);
  return [...days.values()].slice(-DAYS);
}

function hedgeDays(stretches: Stretch[]): HedgeDay[] {
  const days = new Map<string, HedgeDay>();
  for (const s of stretches) {
    for (const { key, share } of daysOf(s)) {
      const day = days.get(key) ?? { day: key, shortSol: 0, price: 0, funding: 0, cost: 0, swing: 0 };
      day.shortSol = s.shortSol;
      day.price += s.hedgePrice * share;
      day.funding += s.hedgeFunding * share;
      day.swing = factOf(s.from.meeting, "Swing change with the hedge, 24 h") ?? day.swing;
      days.set(key, day);
    }
  }
  // Newest first, as the hedge card lists them.
  return [...days.values()].slice(-DAYS).reverse();
}

/** The UTC days a stretch covers and the share of it in each (a stretch over midnight is split by time). */
function daysOf(s: Stretch): { key: string; share: number }[] {
  const span = s.to.at - s.from.at;
  const out: { key: string; share: number }[] = [];
  let t = s.from.at;
  while (t < s.to.at) {
    const midnight = (Math.floor(t / DAY) + 1) * DAY;
    const until = Math.min(midnight, s.to.at);
    out.push({ key: dayOf(t), share: (until - t) / span });
    t = until;
  }
  return out;
}

function hedgeSummary(stretches: Stretch[]): HedgeSummary | null {
  if (stretches.length < 2) return null;
  const first = (stretches[0] as Stretch).from;
  const bare = [first.valueUsd];
  const hedged = [first.valueUsd];
  let pnl = 0;
  for (const s of stretches) {
    pnl += s.hedgePrice + s.hedgeFunding;
    bare.push(s.to.valueUsd);
    hedged.push(s.to.valueUsd + pnl);
  }
  // Swing: the spread of each stretch's return, per square root of hour so uneven gaps count alike.
  const swing = (path: number[]) => {
    const r = stretches.map(
      (s, i) => ((path[i + 1] as number) / (path[i] as number) - 1) / Math.sqrt(s.days * 24 || 1),
    );
    const mean = r.reduce((a, x) => a + x, 0) / r.length;
    return Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / r.length);
  };
  const base = swing(bare);
  return {
    swingCut: base > 0 ? swing(hedged) / base - 1 : 0,
    ddFrom: drawdown(bare),
    ddTo: drawdown(hedged),
  };
}

// ------------------------------------------------------------------------------------------------------ helpers

/** A snapshot value at time `t`, on a straight line between the snapshots around it. */
function at(points: Point[], t: number, value: (p: Point) => number): number {
  let i = 0;
  while (i + 1 < points.length && (points[i + 1] as Point).at <= t) i++;
  const a = points[i] as Point;
  const b = points[i + 1];
  if (!b || b.at === a.at) return value(a);
  const w = Math.min(1, Math.max(0, (t - a.at) / (b.at - a.at)));
  return value(a) + (value(b) - value(a)) * w;
}

function drawdown(path: number[]): number {
  let high = path[0] ?? 0;
  let worst = 0;
  for (const v of path) {
    high = Math.max(high, v);
    if (high > 0) worst = Math.max(worst, 1 - v / high);
  }
  return worst;
}

function sameRange(a: { lower: number; upper: number }, b: { lower: number; upper: number }): boolean {
  const close = (x: number, y: number) => Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  return close(a.lower, b.lower) && close(a.upper, b.upper);
}

/** "12-08", the UTC day. */
function dayOf(t: number): string {
  return new Date(t).toISOString().slice(5, 10);
}

function line(text: string): string {
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}
