import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cardState,
  countdownText,
  type MoveView,
  readSignatureRequest,
  requestForMeeting,
  type SignatureRequest,
  secondsLeft,
  unplaced,
  whySign,
} from "./signatures.ts";

const NOW = Date.parse("2026-12-04T10:00:00.000Z");
const at = (sec: number) => new Date(NOW + sec * 1000).toISOString();

const VIEW: MoveView = {
  base: "ETH",
  quote: "USDC",
  price: 3000,
  from: { min: 2900, max: 3100 },
  to: { min: 2700, max: 3300 },
  swap: 400,
  vault: 1000,
  swapMax: 100,
  shareBps: 4000,
  limitBps: 1000,
  shift: 2,
  shiftMax: 1,
  cooldown: 900,
  cooldownLeft: 0,
  violation: { error: "SwapTooLarge", reason: "The swap is over the tier's share of the vault." },
};

function request(over: Partial<SignatureRequest> = {}): SignatureRequest {
  return {
    id: "sig_0f8fad5b-d9cb-469f-a165-70867728950e",
    kind: "move",
    meetingId: "m1",
    chain: "unichain-sepolia",
    chainId: 1301,
    vault: "0x00000000000000000000000000000000000000aa",
    owner: "0x00000000000000000000000000000000000000bb",
    createdAt: at(-60),
    deadline: at(540),
    fromTier: 1,
    reasons: [],
    revert: VIEW.violation,
    move: {
      from: { tickLower: -60, tickUpper: 60 },
      to: { tickLower: -600, tickUpper: 600 },
      typedData: {
        domain: {
          name: "FamiliarVault",
          version: "1",
          chainId: 1301,
          verifyingContract: "0x00000000000000000000000000000000000000aa",
        },
        types: { Rebalance: [{ name: "nonce", type: "uint256" }] },
        primaryType: "Rebalance",
        message: { nonce: "0" },
      },
      overLimit: true,
      view: VIEW,
    },
    via: null,
    fit: null,
    status: "pending",
    detail: null,
    txHash: null,
    explorerUrl: null,
    ...over,
  };
}

test("the deadline counts down to zero and never below", () => {
  assert.equal(secondsLeft(at(125.9), NOW), 125);
  assert.equal(secondsLeft(at(-5), NOW), 0);
  assert.equal(countdownText(0), "00:00");
  assert.equal(countdownText(582), "09:42");
  assert.equal(countdownText(3723), "1:02:03");
  assert.equal(countdownText(-3), "00:00");
});

test("the card's state: waiting until the deadline, then expired even before the server says so", () => {
  assert.equal(cardState(request(), NOW), "waiting");
  assert.equal(cardState(request({ deadline: at(0) }), NOW), "expired");
  assert.equal(cardState(request({ status: "expired" }), NOW), "expired");
});

test("the card's state: who moved it, and the endings", () => {
  assert.equal(cardState(request({ status: "sent", via: "signature" }), NOW), "sending-signed");
  assert.equal(cardState(request({ status: "sent", via: "alone" }), NOW), "sending-alone");
  assert.equal(cardState(request({ status: "confirmed", via: "signature" }), NOW), "signed");
  assert.equal(cardState(request({ status: "confirmed", via: "alone" }), NOW), "alone");
  assert.equal(cardState(request({ status: "reverted", via: "signature" }), NOW), "reverted");
  assert.equal(cardState(request({ status: "rejected" }), NOW), "rejected");
  assert.equal(cardState(request({ status: "superseded" }), NOW), "replaced");
});

test("a request the card can read passes; a missing or odd field drops it", () => {
  const ok = request();
  const wire = JSON.parse(JSON.stringify({ ...ok, agent: "0x01", toTier: null }));
  assert.equal(readSignatureRequest(wire)?.id, ok.id);
  assert.equal(readSignatureRequest({ ...wire, deadline: "soon" }), null);
  assert.equal(readSignatureRequest({ ...wire, status: "lost" }), null);
  assert.equal(readSignatureRequest({ ...wire, chain: "mainnet" }), null);
  assert.equal(readSignatureRequest({ ...wire, move: { ...wire.move, view: { ...VIEW, price: "3000" } } }), null);
  assert.equal(readSignatureRequest({ ...wire, fit: { to: { tickLower: 0 }, view: VIEW } }), null);
  assert.equal(readSignatureRequest({ ...wire, reasons: undefined }), null);
  assert.equal(readSignatureRequest({ ...wire, reasons: [1] }), null);
  assert.equal(readSignatureRequest({ ...wire, move: { ...wire.move, overLimit: undefined } }), null);
  assert.equal(readSignatureRequest(null), null);
});

test("a request without the card's numbers (the server could not read the pool's tokens) still shows and signs", () => {
  const wire = JSON.parse(JSON.stringify({ ...request(), agent: "0x01", toTier: null }));
  const read = readSignatureRequest({ ...wire, move: { ...wire.move, view: null } });
  assert.equal(read?.move?.view, null);
  assert.deepEqual(read?.move?.typedData, wire.move.typedData);
});

test("Kit's line says why the owner signs: past the tier, or within it for the council's reason", () => {
  assert.equal(whySign(request()), "This move is past what Tier 1 lets us do alone, so it needs your signature.");
  const move = request().move;
  assert.ok(move);
  const within = request({
    move: { ...move, overLimit: false },
    reasons: ["There is no reference price for this pool."],
  });
  assert.equal(
    whySign(within),
    "This move is within Tier 1, but we won't make it alone, so it needs your signature. Why: There is no reference price for this pool.",
  );
  assert.equal(
    whySign({ ...within, reasons: [] }),
    "This move is within Tier 1, but we won't make it alone, so it needs your signature.",
  );
});

test("a meeting's request sits in it; one without a logged meeting stands alone", () => {
  const inMeeting = request({ id: "sig_a", meetingId: "m1" });
  const elsewhere = request({ id: "sig_b", meetingId: "m9" });
  const noMeeting = request({ id: "sig_c", meetingId: null });
  const raise = request({ id: "sig_d", kind: "raise-tier", meetingId: null, move: null });
  const all = [inMeeting, elsewhere, noMeeting, raise];
  assert.equal(requestForMeeting(all, "m1")?.id, "sig_a");
  assert.equal(requestForMeeting(all, "m2"), undefined);
  assert.deepEqual(
    unplaced(all, new Set(["m1"])).map((r) => r.id),
    ["sig_b", "sig_c"],
  );
});
