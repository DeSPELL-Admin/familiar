import { type ChainKey, type Hex, OWNER_SESSION_HEADER, type TickRange } from "@familiar/shared";
import { rangeTicks, type TickGrid } from "./onchain.ts";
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
 * The owner's next pick on the Adjust card: their own prices edge by edge, and the ticks to plan.
 *
 * - `picked` is what the range card sends: both edges rounded to the pool's price decimals. A box this pick did not
 *   change shows the card's range (`shown`, the plan's once it is in), so that edge keeps the owner's own price from
 *   `intent` and the tick it already has: turning a shown price back into a tick would round it outwards again.
 * - An edge the owner moved rounds outwards to the spacing, or takes the vault's tick when it is back at the vault's price.
 * - Moved by one price, two edges move by different numbers of ticks, so the same width on screen keeps the width in
 *   ticks: the vault's when both edges left it (one box after the other, a drag), or the card's when this pick moved
 *   both (a range dragged again). A preset within `slack` ticks of the vault's width is a shift of the vault's width.
 */
export function pickTicks(
  grid: TickGrid,
  now: RangeEdges,
  shown: RangeEdges,
  intent: PriceRange,
  picked: PriceRange,
  decimals: number,
  slack: number,
): { owner: PriceRange; ticks: TickRange } {
  const same = (a: number, b: number) => roundTo(a, decimals) === roundTo(b, decimals);
  const touched = { lo: !same(picked.lo, shown.range.lo), hi: !same(picked.hi, shown.range.hi) };
  const owner = { lo: touched.lo ? picked.lo : intent.lo, hi: touched.hi ? picked.hi : intent.hi };
  const done = (ticks: TickRange) => ({ owner, ticks });
  const atVault = { lo: same(owner.lo, now.range.lo), hi: same(owner.hi, now.range.hi) };
  if (atVault.lo && atVault.hi) return done(now.ticks);
  if (!touched.lo && !touched.hi) return done(shown.ticks);
  const raw = rangeTicks(grid, owner);
  const spacing = grid.tickSpacing;
  const width = (r: PriceRange) => roundTo(r.hi, decimals) - roundTo(r.lo, decimals);
  const sameWidth = (r: PriceRange) => Math.abs(owner.hi - owner.lo - width(r)) <= 1.5 * 10 ** -decimals;
  const all = Number.POSITIVE_INFINITY;
  if (!atVault.lo && !atVault.hi && sameWidth(now.range)) return done(keepWidth(raw, now.ticks, spacing, all));
  if (touched.lo && touched.hi && sameWidth(shown.range)) return done(keepWidth(raw, shown.ticks, spacing, all));
  // Quote per base rises with the tick when the base is currency0; otherwise the low price is the upper tick.
  const keyOf = (side: "lo" | "hi") => ((side === "lo") === grid.baseIsToken0 ? "tickLower" : "tickUpper");
  const edge = (side: "lo" | "hi") => {
    const key = keyOf(side);
    if (!touched[side]) return shown.ticks[key];
    return atVault[side] ? now.ticks[key] : raw[key];
  };
  const lo = edge("lo");
  const hi = edge("hi");
  const next = keyOf("lo") === "tickLower" ? { tickLower: lo, tickUpper: hi } : { tickLower: hi, tickUpper: lo };
  if (!(next.tickLower < next.tickUpper)) return done(raw);
  return done(touched.lo && touched.hi ? keepWidth(next, now.ticks, spacing, slack) : next);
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
