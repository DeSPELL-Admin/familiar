import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { OWNER_SESSION_HEADER } from "@familiar/shared";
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

test("an edge the owner did not touch keeps the vault's tick; moving both edges alike keeps the width", () => {
  // HBAR (8 decimals) is currency1 over USDC (6): the low price is the upper tick. The vault holds 58420..59140,
  // 0.27022 to 0.29039 on screen.
  const grid = { baseIsToken0: false, baseDecimals: 8, quoteDecimals: 6, tickSpacing: 10 };
  const ticks = { tickLower: 58420, tickUpper: 59140 };
  const price = (t: number) => 100 / 1.0001 ** t;
  const range = { lo: price(ticks.tickUpper), hi: price(ticks.tickLower) };
  const now = { range, ticks };
  const slack = roundingSlack(0.28, 4, 10);
  const pick = (lo: number, hi: number) => pickTicks(grid, now, { lo, hi }, 4, slack);
  // Min up 0.0006: only the min edge moves. Max re-rounds to 0.2904 in its box, and rounding that outwards alone
  // would have lowered the lower tick to 58410 (max up, a range the owner never asked for).
  assert.deepEqual(pick(0.2708, 0.2904), { tickLower: 58420, tickUpper: 59120 });
  assert.deepEqual(pick(0.2702, 0.2904), ticks, "both boxes only re-rounded: nothing moves");
  // Both edges up 0.001 (typed one after the other, or the range dragged): the same 720 ticks, where the owner put it.
  assert.deepEqual(pick(0.2712, 0.2914), { tickLower: 58390, tickUpper: 59110 });
  // A real change of both edges stays as picked.
  assert.deepEqual(pick(0.2689, 0.2919), { tickLower: 58360, tickUpper: 59190 });

  // Base as currency0: the min edge is the lower tick.
  const grid0 = { ...grid, baseIsToken0: true };
  const ticks0 = { tickLower: -59140, tickUpper: -58420 };
  const range0 = { lo: 100 * 1.0001 ** ticks0.tickLower, hi: 100 * 1.0001 ** ticks0.tickUpper };
  assert.deepEqual(pickTicks(grid0, { range: range0, ticks: ticks0 }, { lo: 0.2708, hi: 0.2904 }, 4, slack), {
    tickLower: -59120,
    tickUpper: -58420,
  });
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
