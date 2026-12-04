import assert from "node:assert/strict";
import { test } from "node:test";
import { REFERENCE_CLOCK_SKEW_SEC, REFERENCE_MAX_AGE_SEC, REFERENCE_MAX_DEVIATION } from "@familiar/shared";
import { REFERENCE_LIMITS, referenceNotAfter, referenceRefusal } from "./reference.ts";

const NOW = Date.parse("2026-12-04T00:00:00Z");
const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();
const chainlink = (at: string, price = 0.28) => ({ source: "chainlink" as const, price, at });
const LIMIT = REFERENCE_MAX_AGE_SEC.chainlink ?? 0;

test("the shrunk move passes where the agents would move alone: a reference from the chain's source that still counts, near the pool", () => {
  const replay = { source: "mainnet-replay" as const, price: 2000, at: "2025-06-01T00:00:00Z" };
  // The replay price is historic on purpose: it is not aged.
  assert.equal(referenceRefusal("unichain-sepolia", replay, 2030, NOW), null);
  // Chainlink updates on a 0.5% move or once a day, so a quiet feed's price a day old still counts.
  assert.equal(referenceRefusal("hedera-testnet", chainlink(ago(86_400)), 0.2814, NOW), null);
  assert.equal(referenceRefusal("hedera-testnet", chainlink(ago(LIMIT)), 0.28, NOW), null);
  // The shared rule's numbers, not the executor's own.
  assert.equal(REFERENCE_LIMITS.maxDeviation, REFERENCE_MAX_DEVIATION);
  assert.equal(REFERENCE_LIMITS.maxAgeSec, undefined);
  assert.equal(LIMIT, 90_000);
});

test("no reference, the wrong source or a Chainlink price that no longer counts: the agent will not move alone", () => {
  assert.match(referenceRefusal("unichain-sepolia", null, 2000, NOW) ?? "", /no reference price/);
  assert.match(
    referenceRefusal("unichain-sepolia", { source: "mainnet-replay", price: 0, at: ago(0) }, 2000, NOW) ?? "",
    /no reference price/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", { source: "mainnet-replay", price: 0.28, at: ago(0) }, 0.28, NOW) ?? "",
    /this chain's reference is chainlink/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", chainlink(ago(LIMIT + 1)), 0.28, NOW) ?? "",
    /^the Chainlink price is 90001 s old \(limit 90000 s\), so there is no fresh reference and the agent will not move alone$/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", chainlink("not a time"), 0.28, NOW) ?? "",
    /^the Chainlink price has no usable time, so there is no fresh reference/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", chainlink(ago(-(REFERENCE_CLOCK_SKEW_SEC + 5))), 0.28, NOW) ?? "",
    /ahead of our clock/,
  );
  // A little clock skew still counts.
  assert.equal(referenceRefusal("hedera-testnet", chainlink(ago(-(REFERENCE_CLOCK_SKEW_SEC - 1))), 0.28, NOW), null);
});

test("an age override tightens a source that expires and never ages the replay price", () => {
  const tight = { ...REFERENCE_LIMITS, maxAgeSec: 60 };
  assert.equal(referenceRefusal("hedera-testnet", chainlink(ago(60)), 0.28, NOW, tight), null);
  assert.match(
    referenceRefusal("hedera-testnet", chainlink(ago(61)), 0.28, NOW, tight) ?? "",
    /61 s old \(limit 60 s\)/,
  );
  const replay = { source: "mainnet-replay" as const, price: 2000, at: "2025-06-01T00:00:00Z" };
  assert.equal(referenceRefusal("unichain-sepolia", replay, 2000, NOW, tight), null);
});

test("a pool price pushed more than 2% from the reference is refused as possible manipulation", () => {
  const replay = { source: "mainnet-replay" as const, price: 2000, at: ago(0) };
  // The same comparison as the council (gap > limit); 2040 itself is a float hair over 2%.
  assert.equal(referenceRefusal("unichain-sepolia", replay, 2039.9, NOW), null);
  assert.match(referenceRefusal("unichain-sepolia", replay, 2041, NOW) ?? "", /2\.05% from the reference 2000\.00/);
  assert.match(referenceRefusal("unichain-sepolia", replay, 1950, NOW) ?? "", /possible manipulation/);
  assert.match(referenceRefusal("unichain-sepolia", replay, Number.NaN, NOW) ?? "", /possible manipulation/);
  assert.match(referenceRefusal("hedera-testnet", chainlink(ago(10)), 0.29, NOW) ?? "", /3\.57% from the reference/);
});

test("a Chainlink reference stops counting at its time plus the limit; the replay price never does", () => {
  const at = ago(30);
  assert.equal(referenceNotAfter(chainlink(at)), Date.parse(at) + LIMIT * 1000);
  assert.equal(referenceNotAfter(chainlink(at), { ...REFERENCE_LIMITS, maxAgeSec: 10 }), Date.parse(at) + 10_000);
  const replay = { source: "mainnet-replay" as const, price: 2000, at: "2025-06-01T00:00:00Z" };
  assert.equal(referenceNotAfter(replay), null);
  assert.equal(referenceNotAfter(replay, { ...REFERENCE_LIMITS, maxAgeSec: 10 }), null);
  assert.equal(referenceNotAfter(chainlink("not a time")), null);
  assert.equal(referenceNotAfter(null), null);
});
