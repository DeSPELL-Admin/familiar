import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { OWNER_SESSION_HEADER, type TickRange } from "@familiar/shared";
import {
  adjustBadge,
  handedLines,
  keepWidth,
  type OwnerMovePlan,
  type OwnerPrices,
  pickTicks,
  planOwnerMove,
  type RangeEdges,
  readOwnerMovePlan,
  readOwnerMoveResult,
  roundingSlack,
  sendOwnerMove,
} from "./owner-moves.ts";
import { roundTo } from "./range.ts";
import type { MoveView } from "./signatures.ts";

const VIEW: MoveView = {
  base: "tHBAR",
  quote: "tUSD",
  price: 0.05,
  from: { min: 0.05, max: 0.0553 },
  to: { min: 0.0505, max: 0.0558 },
  swap: 40,
  vault: 1980,
  swapMax: 495,
  shareBps: 202,
  limitBps: 2500,
  shift: 0.1,
  shiftMax: 2,
  cooldown: 300,
  cooldownLeft: 0,
  violation: null,
};
const PLAN: OwnerMovePlan = {
  from: { tickLower: 28960, tickUpper: 29960 },
  to: { tickLower: 28860, tickUpper: 29860 },
  same: false,
  view: VIEW,
  alone: true,
  reason: null,
  fit: null,
  fitReason: null,
  pool: { baseIsToken0: false, baseDecimals: 18, quoteDecimals: 18, tickSpacing: 10 },
};

test("a sideways pick keeps the vault's width; a real change of width stays as picked", () => {
  const now = { tickLower: 28960, tickUpper: 29960 };
  // Prices rounded outwards: one spacing wider, centred at 29415 -> the same 1000 ticks around it.
  assert.deepEqual(keepWidth({ tickLower: 28910, tickUpper: 29920 }, now, 10), { tickLower: 28920, tickUpper: 29920 });
  assert.deepEqual(keepWidth({ tickLower: 28900, tickUpper: 29890 }, now, 10), { tickLower: 28900, tickUpper: 29900 });
  assert.deepEqual(keepWidth({ tickLower: 28960, tickUpper: 29960 }, now, 10), now);
  const wider = { tickLower: 28860, tickUpper: 30060 };
  assert.deepEqual(keepWidth(wider, now, 10), wider);
  const narrower = { tickLower: 29000, tickUpper: 29900 };
  assert.deepEqual(keepWidth(narrower, now, 10), narrower);
  // HBAR at 0.05 with four price decimals: each edge rounds by up to about 20 ticks.
  const slack = roundingSlack(0.05, 4, 10);
  assert.equal(slack, 50);
  assert.deepEqual(keepWidth({ tickLower: 28930, tickUpper: 29970 }, now, 10, slack), {
    tickLower: 28950,
    tickUpper: 29950,
  });
  assert.deepEqual(keepWidth(wider, now, 10, slack), wider, "one 0.5% step on each edge is a new width");
});

type Grid = { baseIsToken0: boolean; baseDecimals: number; quoteDecimals: number; tickSpacing: number };
// HBAR (8 decimals) over USDC (6), spacing 10, prices shown to 4 decimals. As currency1 the low price is the upper tick.
const HBAR: Grid = { baseIsToken0: false, baseDecimals: 8, quoteDecimals: 6, tickSpacing: 10 };
// ETH (18) over USDC (6) at about 2000, whole-number prices.
const ETH: Grid = { baseIsToken0: true, baseDecimals: 18, quoteDecimals: 6, tickSpacing: 10 };
const priceAt = (g: Grid, tick: number) =>
  g.baseIsToken0
    ? 1.0001 ** tick * 10 ** (g.baseDecimals - g.quoteDecimals)
    : 10 ** (g.baseDecimals - g.quoteDecimals) / 1.0001 ** tick;
const rangeOf = (g: Grid, t: TickRange) =>
  g.baseIsToken0
    ? { lo: priceAt(g, t.tickLower), hi: priceAt(g, t.tickUpper) }
    : { lo: priceAt(g, t.tickUpper), hi: priceAt(g, t.tickLower) };
/** The tick of the min price edge, or the max one. */
const tickAt = (g: Grid, t: TickRange, side: "lo" | "hi") =>
  (side === "lo") === g.baseIsToken0 ? t.tickLower : t.tickUpper;
const widthOf = (t: TickRange) => t.tickUpper - t.tickLower;

/**
 * The Adjust card's picks as the page makes them: a box rounds both edges to the price decimals (RangeCard), and the
 * plan's range replaces the boxes before the next pick (`planned`) or not yet. A drag sends many picks from where it
 * started, each rounded, with no plan in between; the plan comes back once it stops.
 */
function cardOn(g: Grid, vault: TickRange, dp: number, planned = true) {
  const now = { range: rangeOf(g, vault), ticks: vault };
  const slack = roundingSlack(now.range.lo, dp, g.tickSpacing);
  let shown = now;
  let intent: OwnerPrices = { range: now.range, half: null };
  const pick = (lo: number, hi: number, drag?: RangeEdges, plan = planned) => {
    const r = { lo: roundTo(lo, dp), hi: roundTo(hi, dp) };
    const next = pickTicks(g, { now, shown, intent, picked: r, drag, decimals: dp, slack });
    intent = next.owner;
    shown = { range: plan ? rangeOf(g, next.ticks) : r, ticks: next.ticks };
    return next.ticks;
  };
  /** One drag of the whole range through these offsets from where it started. */
  const dragPath = (offsets: number[]) => {
    const start = shown;
    let ticks = shown.ticks;
    for (const o of offsets) ticks = pick(start.range.lo + o, start.range.hi + o, start, false);
    if (planned) shown = { range: rangeOf(g, ticks), ticks };
    return ticks;
  };
  return {
    vault: { lo: roundTo(now.range.lo, dp), hi: roundTo(now.range.hi, dp) },
    shown: () => shown,
    min: (v: number) => pick(v, shown.range.hi),
    max: (v: number) => pick(shown.range.lo, v),
    /** A preset: both edges at once, not a drag. */
    preset: (lo: number, hi: number) => pick(lo, hi),
    drag: (by: number, steps = 1) => dragPath(Array.from({ length: steps }, (_, i) => (by * (i + 1)) / steps)),
    dragPath,
    /** One edge dragged by its handle: many picks from where it started, the other edge as it was then. */
    dragEdge: (side: "lo" | "hi", by: number, steps: number) => {
      const start = shown.range;
      let ticks = shown.ticks;
      for (let i = 1; i <= steps; i++) {
        const d = (by * i) / steps;
        ticks =
          side === "lo"
            ? pick(start.lo + d, start.hi, undefined, false)
            : pick(start.lo, start.hi + d, undefined, false);
      }
      if (planned) shown = { range: rangeOf(g, ticks), ticks };
      return ticks;
    },
    /** Shrink to fit: the card takes the fit's range. */
    take: (fit: TickRange) => {
      shown = { range: rangeOf(g, fit), ticks: fit };
      intent = { range: shown.range, half: null };
    },
  };
}

const vaultAt = (g: Grid, from: number, width: number) =>
  g.baseIsToken0 ? { tickLower: -from - width, tickUpper: -from } : { tickLower: from, tickUpper: from + width };

test("an edge the owner did not touch keeps the vault's tick", () => {
  const ticks = { tickLower: 58420, tickUpper: 59140 };
  const now = { range: rangeOf(HBAR, ticks), ticks };
  const slack = roundingSlack(0.28, 4, 10);
  const pick = (lo: number, hi: number) =>
    pickTicks(HBAR, {
      now,
      shown: now,
      intent: { range: now.range, half: null },
      picked: { lo, hi },
      decimals: 4,
      slack,
    }).ticks;
  // Min up 0.0006 with max at its shown 0.2904 (the vault's is 0.29039): only the min edge moves. Rounding 0.2904
  // outwards would have lowered the lower tick to 58410: max up, a range the owner never asked for.
  assert.deepEqual(pick(0.2708, 0.2904), { tickLower: 58420, tickUpper: 59120 });
  assert.deepEqual(pick(0.2702, 0.2904), ticks, "both boxes only re-rounded: nothing moves");
  // Both edges up 0.001: the same 720 ticks, where the owner put it. A real change of both stays as picked.
  assert.deepEqual(pick(0.2712, 0.2914), { tickLower: 58390, tickUpper: 59110 });
  assert.deepEqual(pick(0.2689, 0.2919), { tickLower: 58360, tickUpper: 59190 });

  // Base as currency0: the min edge is the lower tick.
  const grid0 = { ...HBAR, baseIsToken0: true };
  const ticks0 = { tickLower: -59140, tickUpper: -58420 };
  const now0 = { range: rangeOf(grid0, ticks0), ticks: ticks0 };
  const picked = { lo: 0.2708, hi: 0.2904 };
  assert.deepEqual(
    pickTicks(grid0, { now: now0, shown: now0, intent: { range: now0.range, half: null }, picked, decimals: 4, slack })
      .ticks,
    {
      tickLower: -59120,
      tickUpper: -58420,
    },
  );
});

// Pool setups the card meets: HBAR either way round and at 0.05 (4 decimals), ETH either way round (whole numbers).
const SETUPS = [
  { name: "HBAR as currency1", g: HBAR, dp: 4, from: 58000, unit: 0.0001 },
  { name: "HBAR as currency0", g: { ...HBAR, baseIsToken0: true }, dp: 4, from: 58000, unit: 0.0001 },
  { name: "ETH as currency0", g: ETH, dp: 0, from: 200000, unit: 1 },
  { name: "ETH as currency1", g: { ...ETH, baseIsToken0: false }, dp: 0, from: -200700, unit: 1 },
  // HBAR near 0.05, where one shown unit is two spacings; and the local chain's tHBAR over tUSD (18 decimals each).
  { name: "HBAR at 0.05", g: HBAR, dp: 4, from: 76000, unit: 0.0001 },
  { name: "tHBAR over tUSD", g: { ...HBAR, baseDecimals: 18, quoteDecimals: 18 }, dp: 4, from: 12500, unit: 0.0001 },
  { name: "tHBAR at 0.05", g: { ...HBAR, baseDecimals: 18, quoteDecimals: 18 }, dp: 4, from: 29400, unit: 0.0001 },
];

test("one box after the other, or a drag, moves the range at the vault's width", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (const planned of [true, false]) {
      for (let k = 0; k < 60; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        for (let i = 1; i <= 20; i++) {
          const d = i * unit;
          const at = `${name} ${planned ? "planned" : "unplanned"} ${k} d=${d}`;
          // Up: Max first so the range stays a range; the plan for Max comes back before Min is typed.
          const up = cardOn(g, vault, dp, planned);
          up.max(up.vault.hi + d);
          assert.equal(widthOf(up.min(up.vault.lo + d)), 720, `up ${at}`);
          // Down: Min first.
          const down = cardOn(g, vault, dp, planned);
          down.min(down.vault.lo - d);
          assert.equal(widthOf(down.max(down.vault.hi - d)), 720, `down ${at}`);
          // And the other way round: the first box narrows the range, the second follows it.
          const upMinFirst = cardOn(g, vault, dp, planned);
          upMinFirst.min(upMinFirst.vault.lo + d);
          assert.equal(widthOf(upMinFirst.max(upMinFirst.vault.hi + d)), 720, `up, Min first ${at}`);
          const downMaxFirst = cardOn(g, vault, dp, planned);
          downMaxFirst.max(downMaxFirst.vault.hi - d);
          assert.equal(widthOf(downMaxFirst.min(downMaxFirst.vault.lo - d)), 720, `down, Max first ${at}`);
        }
        // Dragged slowly about 1%, then again from where it stopped, then back until the min edge is the vault's.
        const dragged = cardOn(g, vault, dp, planned);
        const price = dragged.vault.lo;
        assert.equal(widthOf(dragged.drag(price * 0.01, 40)), 720, `${name} ${k} drag`);
        assert.equal(widthOf(dragged.drag(-price * 0.004, 40)), 720, `${name} ${k} drag again`);
        const back = dragged.vault.lo - dragged.shown().range.lo;
        assert.equal(widthOf(dragged.drag(back, 40)), 720, `${name} ${k} drag back`);
        // After a shift typed one box after the other, dragged back onto the vault's price.
        const typed = cardOn(g, vault, dp, planned);
        typed.max(typed.vault.hi - 3 * unit);
        typed.min(typed.vault.lo - 3 * unit);
        assert.equal(
          widthOf(typed.drag(typed.vault.lo - typed.shown().range.lo, 25)),
          720,
          `${name} ${k} typed, dragged back`,
        );
      }
    }
  }
});

test("after a planned move or Shrink to fit, moving one edge leaves the other where it was", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (let k = 0; k < 30; k++) {
      const vault = vaultAt(g, from + k * 10, 720);
      for (const [edge, other] of [
        ["hi", "lo"],
        ["lo", "hi"],
      ] as const) {
        const sign = edge === "hi" ? 1 : -1;
        const move = (c: ReturnType<typeof cardOn>, by: number) =>
          edge === "hi" ? c.max(c.shown().range.hi + by) : c.min(c.shown().range.lo + by);
        const step = roundTo(vault.tickLower ? rangeOf(g, vault).lo * 0.005 : 0, dp) * sign;
        for (let i = 1; i <= 12; i++) {
          // A shift typed one box after the other, then a 0.5% step on one edge.
          const stepped = cardOn(g, vault, dp);
          stepped.max(stepped.vault.hi + i * unit);
          const kept = tickAt(g, stepped.min(stepped.vault.lo + i * unit), other);
          assert.equal(tickAt(g, move(stepped, step), other), kept, `${name} ${k} shift ${i}, step ${edge}`);
          for (let n = 1; n <= 5; n++) {
            // The same shift, then a few units typed into one box.
            const nudged = cardOn(g, vault, dp);
            nudged.max(nudged.vault.hi + i * unit);
            const was = tickAt(g, nudged.min(nudged.vault.lo + i * unit), other);
            const t = move(nudged, n * unit * sign);
            assert.equal(tickAt(g, t, other), was, `${name} ${k} shift ${i}, ${n} units on ${edge}`);
          }
        }
        // Shrink to fit took a range: a step, or a few units typed, on one edge keeps the fit's other edge.
        const fit = { tickLower: vault.tickLower - 300, tickUpper: vault.tickUpper - 300 };
        for (const by of [step, sign * unit, 2 * sign * unit, 5 * sign * unit]) {
          const shrunk = cardOn(g, vault, dp);
          shrunk.take(fit);
          assert.equal(
            tickAt(g, move(shrunk, by), other),
            tickAt(g, fit, other),
            `${name} ${k} shrunk, ${by} on ${edge}`,
          );
        }
      }
    }
  }
});

test("a preset whose edge shows at the vault's price keeps the vault's tick for it, as the box shows", () => {
  const vault = { tickLower: 58420, tickUpper: 59140 };
  const card = cardOn(HBAR, vault, 4);
  const t = card.preset(card.vault.lo, 0.3);
  assert.equal(t.tickUpper, vault.tickUpper, "the min edge is the vault's");
  assert.ok(t.tickLower < vault.tickLower, "the max edge moved up");
});

test("correcting the second box of a shift still shifts at the vault's width", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (const planned of [true, false]) {
      for (let k = 0; k < 30; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        for (let i = 1; i <= 5; i++) {
          const at = `${name} ${planned ? "planned" : "unplanned"} ${k} i=${i}`;
          // Max up i units, Min mistyped, then Min corrected to the same i units.
          const up = cardOn(g, vault, dp, planned);
          up.max(up.vault.hi + i * unit);
          up.min(up.vault.lo - 3 * unit);
          assert.equal(widthOf(up.min(up.vault.lo + i * unit)), 720, `up ${at}`);
          // Min down first, Max mistyped twice, then corrected.
          const down = cardOn(g, vault, dp, planned);
          down.min(down.vault.lo - i * unit);
          down.max(down.vault.hi + 2 * unit);
          down.max(down.vault.hi - (i + 4) * unit);
          assert.equal(widthOf(down.max(down.vault.hi - i * unit)), 720, `down ${at}`);
        }
      }
    }
  }
});

test("a drag back onto the vault's prices as the boxes show them is no move", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    let home = 0;
    for (const planned of [true, false]) {
      for (let k = 0; k < 30; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        for (let i = 1; i <= 8; i++) {
          const card = cardOn(g, vault, dp, planned);
          card.max(card.vault.hi + i * unit);
          card.min(card.vault.lo + i * unit);
          const start = card.shown().range;
          const by = card.vault.lo - start.lo;
          const t = card.drag(by, 25);
          const end = { lo: roundTo(start.lo + by, dp), hi: roundTo(start.hi + by, dp) };
          if (end.lo !== card.vault.lo || end.hi !== card.vault.hi) continue;
          home++;
          assert.deepEqual(t, vault, `${name} ${planned ? "planned" : "unplanned"} ${k} i=${i}`);
        }
      }
    }
    assert.ok(home > 0, `${name}: no drag ended on the vault's prices`);
  }
});

test("one box typed, then the other edge dragged past the vault's width, leaves the typed box where it was", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (const planned of [true, false]) {
      for (let k = 0; k < 30; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        for (const i of [1, 3, 8]) {
          const at = `${name} ${planned ? "planned" : "unplanned"} ${k} i=${i}`;
          // Max typed up, then the Min handle dragged from where it is to well past Max's shift and back a little.
          const up = cardOn(g, vault, dp, planned);
          const typed = tickAt(g, up.max(up.vault.hi + i * unit), "hi");
          const t = up.dragEdge("lo", (i + 6) * unit, 40);
          assert.equal(tickAt(g, t, "hi"), typed, `up ${at}`);
          assert.equal(tickAt(g, up.dragEdge("lo", -6 * unit, 40), "hi"), typed, `up, back ${at}`);
          // Min typed down, then the Max handle dragged down past it.
          const down = cardOn(g, vault, dp, planned);
          const kept = tickAt(g, down.min(down.vault.lo - i * unit), "lo");
          assert.equal(tickAt(g, down.dragEdge("hi", -(i + 6) * unit, 40), "lo"), kept, `down ${at}`);
        }
      }
    }
  }
});

test("a move the boxes would show as the vault's own prices is no move", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (const planned of [true, false]) {
      for (let k = 0; k < 30; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        const looks = (t: TickRange) => {
          const r = rangeOf(g, t);
          return (
            roundTo(r.lo, dp) === roundTo(rangeOf(g, vault).lo, dp) &&
            roundTo(r.hi, dp) === roundTo(rangeOf(g, vault).hi, dp)
          );
        };
        for (let i = 1; i <= 6; i++) {
          for (let j = -2; j <= 2; j++) {
            // A typed shift, then dragged back home give or take a unit or two.
            const card = cardOn(g, vault, dp, planned);
            card.max(card.vault.hi + i * unit);
            card.min(card.vault.lo + i * unit);
            const t = card.drag(card.vault.lo - card.shown().range.lo + j * unit, 25);
            if (looks(t)) assert.deepEqual(t, vault, `${name} ${planned ? "planned" : "unplanned"} ${k} i=${i} j=${j}`);
          }
        }
      }
    }
  }
});

test("a drag back to where it started, or one no box shows, leaves the ticks where they were", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    let still = 0;
    for (const planned of [true, false]) {
      for (let k = 0; k < 30; k++) {
        const vault = vaultAt(g, from + k * 10, 720);
        const starts: [string, (c: ReturnType<typeof cardOn>) => void][] = [["the vault", () => {}]];
        for (const i of [1, 3, 8]) {
          starts.push([
            `a typed shift of ${i}`,
            (c) => {
              c.max(c.vault.hi + i * unit);
              c.min(c.vault.lo + i * unit);
            },
          ]);
          starts.push([`one box typed ${i} up`, (c) => c.max(c.vault.hi + i * unit)]);
        }
        for (const [what, begin] of starts) {
          for (const sign of [1, -1]) {
            const at = `${name} ${planned ? "planned" : "unplanned"} ${k} from ${what}, ${sign > 0 ? "right" : "left"}`;
            const card = cardOn(g, vault, dp, planned);
            begin(card);
            const was = card.shown().ticks;
            // Out by up to 5 units and back, in one drag.
            const path = [1, 2, 3, 4, 5, 4, 3, 2, 1, 0].map((n) => sign * n * unit);
            assert.deepEqual(card.dragPath(path), was, `out and back, ${at}`);
            assert.deepEqual(card.dragPath([0]), was, `pressed, not moved, ${at}`);
            // Jitter under half a unit, when it changes no box.
            const r = card.shown().range;
            const j = sign * 0.4 * unit;
            const kept = (d: number) =>
              roundTo(r.lo + d, dp) === roundTo(r.lo, dp) && roundTo(r.hi + d, dp) === roundTo(r.hi, dp);
            if (!kept(j) || !kept(-j)) continue;
            still++;
            assert.deepEqual(card.dragPath([j, -j, j / 2, 0]), was, `jitter, ${at}`);
          }
        }
      }
    }
    assert.ok(still > 0, `${name}: no jitter left the boxes as they were`);
  }
});

test("a new width stays a new width", () => {
  const vault = { tickLower: 58420, tickUpper: 59140 };
  const card = cardOn(HBAR, vault, 4);
  // One 0.5% step on Max: wider by that step, the min edge where it was.
  const wider = card.max(card.vault.hi + 0.0015);
  assert.equal(wider.tickUpper, vault.tickUpper);
  assert.ok(widthOf(wider) >= 770, `${widthOf(wider)}`);
  // Then Min down the same: wider again, not a shift.
  assert.ok(widthOf(card.min(card.vault.lo - 0.0014)) >= 820);
});

test("the badge: nothing moved, within the tier, or the owner's signature", () => {
  assert.equal(adjustBadge(null), "none");
  assert.equal(adjustBadge({ same: true, alone: false }), "none");
  assert.equal(adjustBadge({ same: false, alone: true }), "alone");
  assert.equal(adjustBadge({ same: false, alone: false }), "sign");
});

test("the server's plan and result are read only in the shape the card uses", () => {
  assert.deepEqual(readOwnerMovePlan({ ...PLAN, violation: "0x", blockNumber: "12" }), {
    ...PLAN,
    violation: "0x",
    blockNumber: "12",
  });
  assert.equal(readOwnerMovePlan({ ...PLAN, view: { ...VIEW, price: "0.05" } }), null);
  assert.equal(readOwnerMovePlan({ ...PLAN, alone: "yes" }), null);
  const { pool: _pool, ...noPool } = PLAN;
  assert.equal(readOwnerMovePlan(noPool), null, "without the vault's pool the card cannot turn prices into ticks");
  assert.equal(readOwnerMovePlan({ ...PLAN, pool: { ...PLAN.pool, tickSpacing: 0 } }), null);
  assert.equal(readOwnerMovePlan({ ...PLAN, pool: { ...PLAN.pool, baseIsToken0: 1 } }), null);
  assert.equal(readOwnerMovePlan({ ...PLAN, to: { tickLower: 1.5, tickUpper: 2 } }), null);
  const hash = `0x${"ab".repeat(32)}`;
  assert.deepEqual(
    readOwnerMoveResult({
      via: "alone",
      execution: { meetingId: "owner_1", status: "sent", txHash: hash, explorerUrl: "https://x/tx", agent: "0x1" },
    }),
    { via: "alone", execution: { meetingId: "owner_1", status: "sent", txHash: hash, explorerUrl: "https://x/tx" } },
  );
  assert.equal(readOwnerMoveResult({ via: "alone", execution: { meetingId: "owner_1", status: "sent" } }), null);
  assert.equal(readOwnerMoveResult({ via: "signature", request: { id: "sig_1" } }), null, "not a whole request");
  assert.equal(readOwnerMoveResult({ via: "other" }), null);
});

test("plan and move carry the owner's session; the plan names the ticks only when given", async () => {
  const sent: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fetched = mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    sent.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    return Response.json(PLAN);
  });
  try {
    const SESSION = "eyJvd25lciI6IjB4MTIzIn0";
    const VAULT = "0x00000000000000000000000000000000000000aa";
    const now = await planOwnerMove("hedera-testnet", VAULT, null, SESSION);
    assert.ok(now.ok);
    await planOwnerMove("hedera-testnet", VAULT, PLAN.to, SESSION);
    const moved = await sendOwnerMove("hedera-testnet", VAULT, PLAN.to, SESSION);
    assert.equal(moved.ok, false, "a plan is not a move's answer");
    assert.deepEqual(
      sent.map((s) => [s.method, s.url, s.headers.get(OWNER_SESSION_HEADER), s.body]),
      [
        ["GET", `/api/moves/plan?chain=hedera-testnet&vault=${VAULT}`, SESSION, null],
        ["GET", `/api/moves/plan?chain=hedera-testnet&vault=${VAULT}&tickLower=28860&tickUpper=29860`, SESSION, null],
        ["POST", "/api/moves", SESSION, { chain: "hedera-testnet", vault: VAULT, to: PLAN.to }],
      ],
    );
    assert.equal(sent[2]?.headers.get("content-type"), "application/json");
  } finally {
    fetched.mock.restore();
  }
});

test("once a handed request ends, Kit says how; nothing while it is open", () => {
  const label = (r: { min: number; max: number }) => `${r.min} – ${r.max}`;
  const kept = { min: 0.05, max: 0.0553 };
  const move = { from: PLAN.from, to: PLAN.to, typedData: {} as never, overLimit: true, view: VIEW };
  const open = { status: "pending" as const, via: null, fit: null, move };
  assert.deepEqual(handedLines(open, kept, 2, label), []);
  assert.deepEqual(handedLines({ ...open, status: "sent", via: "signature" }, kept, 2, label), []);
  assert.deepEqual(handedLines({ ...open, status: "confirmed", via: "signature" }, kept, 2, label), [
    { agent: "kit", text: "Signed. Moved to 0.0505 – 0.0558." },
    { agent: "nyx", text: "Your call, not ours." },
  ]);
  const fit = { to: PLAN.to, view: { ...VIEW, to: { min: 0.0502, max: 0.0555 } } };
  assert.deepEqual(handedLines({ ...open, status: "confirmed", via: "alone", fit }, kept, 2, label), [
    { agent: "kit", text: "Moved to 0.0502 – 0.0555. Inside Tier 2, so no signature." },
  ]);
  assert.match(handedLines({ ...open, status: "reverted", via: "signature" }, kept, 2, label)[0]?.text ?? "", /failed/);
  assert.deepEqual(handedLines({ ...open, status: "rejected" }, kept, 2, label), [
    { agent: "kit", text: "Kept 0.05 – 0.0553." },
  ]);
});
