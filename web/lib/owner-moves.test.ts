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

// HBAR (8 decimals) over USDC (6), spacing 10, prices shown to 4 decimals. As currency1 the low price is the upper tick.
const HBAR = { baseIsToken0: false, baseDecimals: 8, quoteDecimals: 6, tickSpacing: 10 };
const priceAt = (grid: typeof HBAR, tick: number) => (grid.baseIsToken0 ? 1.0001 ** tick * 100 : 100 / 1.0001 ** tick);
const rangeOf = (grid: typeof HBAR, t: TickRange) =>
  grid.baseIsToken0
    ? { lo: priceAt(grid, t.tickLower), hi: priceAt(grid, t.tickUpper) }
    : { lo: priceAt(grid, t.tickUpper), hi: priceAt(grid, t.tickLower) };

/**
 * The Adjust card's picks as the page makes them: a box or a drag rounds both edges to the price decimals (RangeCard),
 * an edge whose box did not change keeps the owner's own price, and the plan's range replaces the boxes before the next
 * pick (`planned`) or not yet.
 */
function cardOn(grid: typeof HBAR, vault: TickRange, planned = true) {
  const dp = 4;
  const now = { range: rangeOf(grid, vault), ticks: vault };
  const slack = roundingSlack(now.range.lo, dp, grid.tickSpacing);
  let shown = now;
  let intent = now.range;
  const moved = (a: number, b: number) => roundTo(a, dp) !== roundTo(b, dp);
  const pick = (lo: number, hi: number) => {
    const r = { lo: roundTo(lo, dp), hi: roundTo(hi, dp) };
    const owner = {
      lo: moved(r.lo, shown.range.lo) ? r.lo : intent.lo,
      hi: moved(r.hi, shown.range.hi) ? r.hi : intent.hi,
    };
    const next = pickTicks(grid, now, shown, owner, dp, slack);
    intent = owner;
    shown = { range: planned ? rangeOf(grid, next) : r, ticks: next };
    return next;
  };
  return {
    vault: { lo: roundTo(now.range.lo, dp), hi: roundTo(now.range.hi, dp) },
    min: (v: number) => pick(v, shown.range.hi),
    max: (v: number) => pick(shown.range.lo, v),
    drag: (d: number) => pick(shown.range.lo + d, shown.range.hi + d),
  };
}

const widthOf = (t: TickRange) => t.tickUpper - t.tickLower;

test("an edge the owner did not touch keeps the vault's tick", () => {
  const ticks = { tickLower: 58420, tickUpper: 59140 };
  const now = { range: rangeOf(HBAR, ticks), ticks };
  const slack = roundingSlack(0.28, 4, 10);
  const pick = (lo: number, hi: number) => pickTicks(HBAR, now, now, { lo, hi }, 4, slack);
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
  assert.deepEqual(pickTicks(grid0, now0, now0, { lo: 0.2708, hi: 0.2904 }, 4, slack), {
    tickLower: -59120,
    tickUpper: -58420,
  });
});

test("one box after the other, or a drag, moves the range at the vault's width", () => {
  for (const grid of [HBAR, { ...HBAR, baseIsToken0: true }]) {
    for (const planned of [true, false]) {
      for (let lower = 58000; lower < 59000; lower += 10) {
        const vault = grid.baseIsToken0
          ? { tickLower: -lower - 720, tickUpper: -lower }
          : { tickLower: lower, tickUpper: lower + 720 };
        for (let i = 1; i <= 30; i++) {
          const d = i * 0.0001;
          const at = `${grid.baseIsToken0 ? "base0" : "base1"} ${planned ? "planned" : "unplanned"} ${lower} d=${d}`;
          // Up: Max first so the range stays a range; the plan for Max comes back before Min is typed.
          const up = cardOn(grid, vault, planned);
          up.max(up.vault.hi + d);
          const shifted = up.min(up.vault.lo + d);
          assert.equal(widthOf(shifted), 720, `up ${at}`);
          // Under a spacing (0.00028 here) it may round back to where it is; from two spacings on it moves.
          if (d >= 0.0006) assert.notDeepEqual(shifted, vault, `up ${at}`);
          // Down: Min first.
          const down = cardOn(grid, vault, planned);
          down.min(down.vault.lo - d);
          assert.equal(widthOf(down.max(down.vault.hi - d)), 720, `down ${at}`);
        }
        // Dragged 1%, then again from where the plan put it.
        const dragged = cardOn(grid, vault, planned);
        assert.equal(widthOf(dragged.drag(0.0028)), 720);
        assert.equal(widthOf(dragged.drag(-0.0011)), 720);
      }
    }
  }
});

test("a new width stays a new width", () => {
  const vault = { tickLower: 58420, tickUpper: 59140 };
  const card = cardOn(HBAR, vault);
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
