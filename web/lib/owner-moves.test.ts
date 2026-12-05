import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { OWNER_SESSION_HEADER, type TickRange } from "@familiar/shared";
import {
  adjustBadge,
  handedLines,
  keepWidth,
  type OwnerMovePlan,
  pickTicks,
  planOwnerMove,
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
 * The Adjust card's picks as the page makes them: a box or a drag rounds both edges to the price decimals (RangeCard),
 * and the plan's range replaces the boxes before the next pick (`planned`) or not yet.
 */
function cardOn(g: Grid, vault: TickRange, dp: number, planned = true) {
  const now = { range: rangeOf(g, vault), ticks: vault };
  const slack = roundingSlack(now.range.lo, dp, g.tickSpacing);
  let shown = now;
  let intent = now.range;
  const pick = (lo: number, hi: number) => {
    const r = { lo: roundTo(lo, dp), hi: roundTo(hi, dp) };
    const next = pickTicks(g, now, shown, intent, r, dp, slack);
    intent = next.owner;
    shown = { range: planned ? rangeOf(g, next.ticks) : r, ticks: next.ticks };
    return next.ticks;
  };
  return {
    vault: { lo: roundTo(now.range.lo, dp), hi: roundTo(now.range.hi, dp) },
    shown: () => shown,
    min: (v: number) => pick(v, shown.range.hi),
    max: (v: number) => pick(shown.range.lo, v),
    drag: (d: number) => pick(shown.range.lo + d, shown.range.hi + d),
    /** Shrink to fit: the card takes the fit's range. */
    take: (t: TickRange) => {
      shown = { range: rangeOf(g, t), ticks: t };
      intent = shown.range;
    },
  };
}

const vaultAt = (g: Grid, from: number, width: number) =>
  g.baseIsToken0 ? { tickLower: -from - width, tickUpper: -from } : { tickLower: from, tickUpper: from + width };

test("an edge the owner did not touch keeps the vault's tick", () => {
  const ticks = { tickLower: 58420, tickUpper: 59140 };
  const now = { range: rangeOf(HBAR, ticks), ticks };
  const slack = roundingSlack(0.28, 4, 10);
  const pick = (lo: number, hi: number) => pickTicks(HBAR, now, now, now.range, { lo, hi }, 4, slack).ticks;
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
  assert.deepEqual(pickTicks(grid0, now0, now0, now0.range, { lo: 0.2708, hi: 0.2904 }, 4, slack).ticks, {
    tickLower: -59120,
    tickUpper: -58420,
  });
});

// Pool setups the card meets: HBAR either way round (4 decimals), ETH either way round (whole numbers).
const SETUPS = [
  { name: "HBAR as currency1", g: HBAR, dp: 4, from: 58000, unit: 0.0001 },
  { name: "HBAR as currency0", g: { ...HBAR, baseIsToken0: true }, dp: 4, from: 58000, unit: 0.0001 },
  { name: "ETH as currency0", g: ETH, dp: 0, from: 200000, unit: 1 },
  { name: "ETH as currency1", g: { ...ETH, baseIsToken0: false }, dp: 0, from: -200700, unit: 1 },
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
        }
        // Dragged about 1%, then again from where the plan put it, then back until an edge sits on the vault's price.
        const dragged = cardOn(g, vault, dp, planned);
        const price = dragged.vault.lo;
        assert.equal(widthOf(dragged.drag(price * 0.01)), 720, `${name} ${k} drag`);
        assert.equal(widthOf(dragged.drag(-price * 0.004)), 720, `${name} ${k} drag again`);
        const back = dragged.vault.lo - dragged.shown().range.lo;
        assert.equal(widthOf(dragged.drag(back)), 720, `${name} ${k} drag back`);
      }
    }
  }
});

test("after a planned move or Shrink to fit, moving one edge leaves the other where it was", () => {
  for (const { name, g, dp, from, unit } of SETUPS) {
    for (let k = 0; k < 60; k++) {
      const vault = vaultAt(g, from + k * 10, 720);
      for (const [edge, other] of [
        ["hi", "lo"],
        ["lo", "hi"],
      ] as const) {
        const sign = edge === "hi" ? 1 : -1;
        const move = (c: ReturnType<typeof cardOn>, by: number) =>
          edge === "hi" ? c.max(c.shown().range.hi + by) : c.min(c.shown().range.lo + by);
        // A shift typed one box after the other, then a 0.5% step on one edge, then a small typed edit on it.
        const card = cardOn(g, vault, dp);
        card.max(card.vault.hi + 7 * unit);
        const kept = tickAt(g, card.min(card.vault.lo + 7 * unit), other);
        const step = card.vault.lo * 0.005 * sign;
        assert.equal(tickAt(g, move(card, step), other), kept, `${name} ${k} step ${edge}`);
        assert.equal(tickAt(g, move(card, 3 * unit * sign), other), kept, `${name} ${k} nudge ${edge}`);

        // Shrink to fit took a range: a step on one edge keeps the fit's other edge.
        const fit = { tickLower: vault.tickLower - 300, tickUpper: vault.tickUpper - 300 };
        const shrunk = cardOn(g, vault, dp);
        shrunk.take(fit);
        assert.equal(tickAt(g, move(shrunk, step), other), tickAt(g, fit, other), `${name} ${k} shrunk ${edge}`);
      }
    }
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
