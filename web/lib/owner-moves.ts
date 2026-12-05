import { type ChainKey, type Hex, OWNER_SESSION_HEADER, type TickRange } from "@familiar/shared";
import { edgeTick, exactTick, rangeTicks, type TickGrid, tickRangePrices } from "./onchain.ts";
import { type PriceRange, roundTo } from "./range.ts";
import {
  type Answer,
  call,
  type FitPlan,
  isFitPlan,
  isMoveView,
  type MoveView,
  readSignatureRequest,
  type SignatureRequest,
} from "./signatures.ts";

/**
 * The owner's own range ("Adjust the range"): the server's plan for moving the vault to a range the owner picked, and
 * the move itself (`server/src/executor/executor.ts`, `OwnerMovePlan` and `ownerMove`). This keeps the fields the card
 * prints or sends.
 */
export interface OwnerMovePlan {
  from: TickRange;
  to: TickRange;
  /** `to` is the vault's range now: nothing to move. */
  same: boolean;
  view: MoveView;
  /** The agent may send it alone now: within the tier, inside the price window, past its reference checks. */
  alone: boolean;
  /** Why not alone; null when alone. */
  reason: string | null;
  /** "Shrink to fit": the largest move toward it the agent may send alone, when over the tier's limits. */
  fit: FitPlan | null;
  fitReason: string | null;
  /** The vault's own pool, to turn the owner's prices into its ticks (not the web's deploy record). */
  pool: TickGrid;
}

/** What became of the move: sent by the agent wallet alone, or a signature request for the owner. */
export type OwnerMoveResult =
  | { via: "alone"; execution: { meetingId: string; txHash: Hex | null; explorerUrl: string | null; status: string } }
  | { via: "signature"; request: SignatureRequest };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const isStr = (x: unknown): x is string => typeof x === "string";
const isRange = (x: unknown): x is TickRange =>
  isObject(x) && Number.isInteger(x.tickLower) && Number.isInteger(x.tickUpper);
const isDecimals = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 36;
const isGrid = (x: unknown): x is TickGrid =>
  isObject(x) &&
  typeof x.baseIsToken0 === "boolean" &&
  isDecimals(x.baseDecimals) &&
  isDecimals(x.quoteDecimals) &&
  Number.isInteger(x.tickSpacing) &&
  (x.tickSpacing as number) > 0;

export function readOwnerMovePlan(x: unknown): OwnerMovePlan | null {
  const ok =
    isObject(x) &&
    isRange(x.from) &&
    isRange(x.to) &&
    typeof x.same === "boolean" &&
    isMoveView(x.view) &&
    typeof x.alone === "boolean" &&
    (x.reason === null || isStr(x.reason)) &&
    (x.fit === null || isFitPlan(x.fit)) &&
    (x.fitReason === null || isStr(x.fitReason)) &&
    isGrid(x.pool);
  return ok ? (x as unknown as OwnerMovePlan) : null;
}

export function readOwnerMoveResult(x: unknown): OwnerMoveResult | null {
  if (!isObject(x)) return null;
  if (x.via === "signature") {
    const request = readSignatureRequest(x.request);
    return request ? { via: "signature", request } : null;
  }
  const e = x.execution;
  if (
    x.via === "alone" &&
    isObject(e) &&
    isStr(e.meetingId) &&
    isStr(e.status) &&
    (e.txHash === null || (isStr(e.txHash) && /^0x[0-9a-fA-F]{64}$/.test(e.txHash))) &&
    (e.explorerUrl === null || isStr(e.explorerUrl))
  ) {
    return {
      via: "alone",
      execution: {
        meetingId: e.meetingId,
        status: e.status,
        txHash: e.txHash as Hex | null,
        explorerUrl: e.explorerUrl as string | null,
      },
    };
  }
  return null;
}

const asOwner = (session: string) => ({ [OWNER_SESSION_HEADER]: session });

/** The plan for `to`, or for the range the vault has now (`to` null: the card's starting point). */
export function planOwnerMove(
  chain: ChainKey,
  vault: string,
  to: TickRange | null,
  session: string,
): Promise<Answer<OwnerMovePlan>> {
  const q = new URLSearchParams({ chain, vault });
  if (to) {
    q.set("tickLower", String(to.tickLower));
    q.set("tickUpper", String(to.tickUpper));
  }
  return call(`/api/moves/plan?${q}`, readOwnerMovePlan, undefined, asOwner(session));
}

export function sendOwnerMove(
  chain: ChainKey,
  vault: string,
  to: TickRange,
  session: string,
): Promise<Answer<OwnerMoveResult>> {
  return call("/api/moves", readOwnerMoveResult, { chain, vault, to }, asOwner(session));
}

/**
 * Ticks for the owner's picked prices, keeping the vault's width when the pick is only a shift. Prices round outwards
 * to the tick spacing, so a range dragged sideways comes out one spacing wider or narrower than it was; the agents
 * never change the width (the vault answers `WidthChanged`), so within one spacing it is the same width, centred where
 * the owner put it. The price boxes round each edge to the pool's price decimals too: `slack` is how many ticks that adds
 * (`roundingSlack`). A real change of width (the steps move an edge by 0.5%, many spacings) stays as picked.
 */
export function keepWidth(picked: TickRange, now: TickRange, spacing: number, slack = spacing): TickRange {
  const width = now.tickUpper - now.tickLower;
  if (Math.abs(picked.tickUpper - picked.tickLower - width) > Math.max(spacing, slack)) return picked;
  const centre = (picked.tickLower + picked.tickUpper) / 2;
  const tickLower = Math.round((centre - width / 2) / spacing) * spacing;
  return { tickLower, tickUpper: tickLower + width };
}

/**
 * Ticks a sideways pick can change the width by: the tick spacing (prices round outwards to it) and one price decimal
 * at each edge (0.0001 at a price of 0.05 is about 20 ticks).
 */
export function roundingSlack(price: number, decimals: number, spacing: number): number {
  const perEdge = Math.ceil(Math.log(1 + 10 ** -decimals / price) / Math.log(1.0001));
  return spacing + 2 * perEdge;
}

/** A range as prices on screen (quote per base) and as the ticks they stand for. */
export type RangeEdges = { range: PriceRange; ticks: TickRange };

/**
 * The owner's own prices on the Adjust card, edge by edge, and the box that began a shift typed one box after the other
 * (`half`): set alone, then kept while the other box is typed and retyped, until the two are the vault's width apart.
 */
export interface OwnerPrices {
  range: PriceRange;
  half: "lo" | "hi" | null;
}

/** One pick on the Adjust card, with what the card had before it. */
export interface CardPick {
  /** The vault's range now. */
  now: RangeEdges;
  /** What the card shows (the plan's range once it is in) and the ticks it plans. */
  shown: RangeEdges;
  intent: OwnerPrices;
  /** What the range card sends: both edges rounded to the pool's price decimals. */
  picked: PriceRange;
  /** The whole range dragged sideways (RangeCard says so): where the drag started, as the card showed it then. */
  drag?: RangeEdges | undefined;
  decimals: number;
  /** Ticks the price rounding can change a width by (`roundingSlack`). */
  slack: number;
}

/**
 * The owner's next pick on the Adjust card: their own prices, and the ticks to plan.
 *
 * - A drag of the whole range moves the ticks it started on by the whole number of spacings nearest to how far it moved
 *   the prices: the width stays, and a drag back to where it started, or one no box shows, moves nothing.
 * - A box this pick did not change keeps the tick the card shows: turning its shown price back into a tick would round
 *   it outwards again.
 * - A box the owner changed rounds outwards to the spacing, or takes the vault's tick back at the vault's price.
 * - One box after the other: when the other box follows the one that began it (`half`), and the two typed prices are
 *   the vault's width apart on screen, it is a shift of the vault's width (moved by one price, the edges move by
 *   different numbers of ticks): the first box keeps its tick and the second sits the vault's width from it. A preset
 *   within `slack` ticks of the vault's width is a shift too, centred where the owner put it.
 * - Ticks the boxes would show as the vault's own prices are the vault's ticks: a move the owner cannot see is no move.
 */
export function pickTicks(grid: TickGrid, p: CardPick): { owner: OwnerPrices; ticks: TickRange } {
  const next = pickRaw(grid, p);
  // Ticks whose prices the boxes would show as the vault's own: no move, whatever the rounding on the way said.
  const shows = tickRangePrices(grid, next.ticks);
  const same = (a: number, b: number) => roundTo(a, p.decimals) === roundTo(b, p.decimals);
  const home = same(shows.lo, p.now.range.lo) && same(shows.hi, p.now.range.hi);
  return home ? { owner: next.owner, ticks: p.now.ticks } : next;
}

/** `pickTicks` up to its last rule. */
function pickRaw(grid: TickGrid, p: CardPick): { owner: OwnerPrices; ticks: TickRange } {
  const { now, shown, intent, picked, decimals } = p;
  const spacing = grid.tickSpacing;
  const all = Number.POSITIVE_INFINITY;
  const same = (a: number, b: number) => roundTo(a, decimals) === roundTo(b, decimals);
  if (p.drag) {
    const owner = { range: picked, half: null };
    // Dragged back onto the vault's prices as the boxes show them: no move, whatever the width rounding says.
    if (same(picked.lo, now.range.lo) && same(picked.hi, now.range.hi)) return { owner, ticks: now.ticks };
    // Measured from where the drag started, so a drag back there, or one no box shows, is that start's own ticks. Each
    // event re-rounding the ticks it got from the last one would drift a spacing on the way.
    const from = p.drag;
    const moved = (side: "lo" | "hi") =>
      exactTick(grid, picked[side]) - exactTick(grid, roundTo(from.range[side], decimals));
    const by = Math.round((moved("lo") + moved("hi")) / 2 / spacing) * spacing;
    return { owner, ticks: { tickLower: from.ticks.tickLower + by, tickUpper: from.ticks.tickUpper + by } };
  }
  const touched = { lo: !same(picked.lo, shown.range.lo), hi: !same(picked.hi, shown.range.hi) };
  if (!touched.lo && !touched.hi) return { owner: intent, ticks: shown.ticks };
  // Quote per base rises with the tick when the base is currency0; otherwise the low price is the upper tick.
  const keyOf = (side: "lo" | "hi") => ((side === "lo") === grid.baseIsToken0 ? "tickLower" : "tickUpper");
  const alone = touched.lo === touched.hi ? null : touched.lo ? "lo" : "hi";
  // The box that began a shift (`half`): still on the tick its typed price gives, or on the vault's tick within a
  // spacing of it, put back because the boxes would show that tick's price as the vault's own.
  const half = intent.half;
  const typed = half === null ? null : edgeTick(grid, intent.range[half], half);
  const unseen = (h: "lo" | "hi", t: number) =>
    sameTicks(shown.ticks, now.ticks) && Math.abs(t - shown.ticks[keyOf(h)]) <= spacing;
  const partner =
    alone !== null &&
    half !== null &&
    half !== alone &&
    typed !== null &&
    (typed === shown.ticks[keyOf(half)] || unseen(half, typed))
      ? half
      : null;
  const priceOf = (side: "lo" | "hi") =>
    touched[side] ? picked[side] : side === partner ? intent.range[side] : shown.range[side];
  const range = { lo: priceOf("lo"), hi: priceOf("hi") };
  const done = (ticks: TickRange, next: "lo" | "hi" | null) => ({ owner: { range, half: next }, ticks });
  const atVault = { lo: same(range.lo, now.range.lo), hi: same(range.hi, now.range.hi) };
  if (atVault.lo && atVault.hi) return done(now.ticks, null);
  const raw = rangeTicks(grid, range);
  const vaultWidth = roundTo(now.range.hi, decimals) - roundTo(now.range.lo, decimals);
  const sameWidth = Math.abs(range.hi - range.lo - vaultWidth) <= 1.5 * 10 ** -decimals;
  if (!atVault.lo && !atVault.hi && sameWidth) {
    if (alone === null) return done(keepWidth(raw, now.ticks, spacing, all), null);
    if (partner !== null) {
      // The first box stays on the tick its typed price gave; the second sits the vault's width from it. Re-centring
      // would move the first box, and keep moving it through an edge drag that passes this width.
      const width = now.ticks.tickUpper - now.ticks.tickLower;
      const key = keyOf(partner);
      const at = typed ?? shown.ticks[key];
      return done(
        key === "tickLower" ? { tickLower: at, tickUpper: at + width } : { tickLower: at - width, tickUpper: at },
        null,
      );
    }
  }
  const edge = (side: "lo" | "hi") => {
    const key = keyOf(side);
    if (!touched[side]) return shown.ticks[key];
    return atVault[side] ? now.ticks[key] : raw[key];
  };
  const lo = edge("lo");
  const hi = edge("hi");
  const next = keyOf("lo") === "tickLower" ? { tickLower: lo, tickUpper: hi } : { tickLower: hi, tickUpper: lo };
  if (!(next.tickLower < next.tickUpper)) return done(raw, null);
  // A second box corrected stays the second half of the shift the first box began.
  return alone === null ? done(keepWidth(next, now.ticks, spacing, p.slack), null) : done(next, partner ?? alone);
}

export const sameTicks = (a: TickRange, b: TickRange) => a.tickLower === b.tickLower && a.tickUpper === b.tickUpper;

/** The card's badge: nothing moved yet, the agents may do it alone, or it needs the owner's signature. */
export function adjustBadge(plan: Pick<OwnerMovePlan, "same" | "alone"> | null): "none" | "alone" | "sign" {
  if (!plan || plan.same) return "none";
  return plan.alone ? "alone" : "sign";
}

export type AgentLine = { agent: "kit" | "nyx"; text: string };

type Prices = { min: number; max: number };

/**
 * What Kit and Nyx say once a request the Adjust card handed over ends: signed and moved, shrunk and moved alone,
 * failed on chain, or rejected or expired (the range stays at `kept`). Nothing while it is still open.
 */
export function handedLines(
  r: Pick<SignatureRequest, "status" | "via" | "fit" | "move">,
  kept: Prices,
  tier: number,
  label: (r: Prices) => string,
): AgentLine[] {
  if (r.status === "confirmed" && r.via === "alone" && r.fit) {
    return [{ agent: "kit", text: `Moved to ${label(r.fit.view.to)}. Inside Tier ${tier}, so no signature.` }];
  }
  if (r.status === "confirmed") {
    const to = r.move?.view?.to;
    return [
      { agent: "kit", text: to ? `Signed. Moved to ${label(to)}.` : "Signed. The range moved." },
      { agent: "nyx", text: "Your call, not ours." },
    ];
  }
  if (r.status === "reverted") {
    return [{ agent: "kit", text: "The move failed on chain, so the range stays where it was." }];
  }
  if (r.status === "rejected" || r.status === "expired") return [{ agent: "kit", text: `Kept ${label(kept)}.` }];
  return [];
}
