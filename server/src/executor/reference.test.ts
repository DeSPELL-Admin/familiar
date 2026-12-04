import assert from "node:assert/strict";
import { test } from "node:test";
import { REFERENCE_LIMITS, referenceNotAfter, referenceRefusal } from "./reference.ts";

const NOW = Date.parse("2026-12-04T00:00:00Z");
const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();

test("the shrunk move passes where the agents would move alone: a fresh reference from the chain's source, near the pool", () => {
  const replay = { source: "mainnet-replay" as const, price: 2000, at: "2025-06-01T00:00:00Z" };
  // The replay price is historic on purpose: it is not aged.
  assert.equal(referenceRefusal("unichain-sepolia", replay, 2030, NOW), null);
  assert.equal(referenceRefusal("hedera-testnet", { source: "pyth", price: 0.28, at: ago(30) }, 0.2814, NOW), null);
  assert.equal(REFERENCE_LIMITS.maxDeviation, 0.02);
  assert.equal(REFERENCE_LIMITS.maxAgeSec, 60);
});

test("no reference, the wrong source or a stale Pyth price: the agent will not move alone", () => {
  assert.match(referenceRefusal("unichain-sepolia", null, 2000, NOW) ?? "", /no reference price/);
  assert.match(
    referenceRefusal("unichain-sepolia", { source: "mainnet-replay", price: 0, at: ago(0) }, 2000, NOW) ?? "",
    /no reference price/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", { source: "mainnet-replay", price: 0.28, at: ago(0) }, 0.28, NOW) ?? "",
    /this chain's reference is pyth/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", { source: "pyth", price: 0.28, at: ago(61) }, 0.28, NOW) ?? "",
    /61 s old \(limit 60 s\)/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", { source: "pyth", price: 0.28, at: "not a time" }, 0.28, NOW) ?? "",
    /no usable publish time/,
  );
  assert.match(
    referenceRefusal("hedera-testnet", { source: "pyth", price: 0.28, at: ago(-10) }, 0.28, NOW) ?? "",
    /no usable publish time/,
  );
  // A little clock skew is still fresh.
  assert.equal(referenceRefusal("hedera-testnet", { source: "pyth", price: 0.28, at: ago(-4) }, 0.28, NOW), null);
});

test("a pool price pushed more than 2% from the reference is refused as possible manipulation", () => {
  const replay = { source: "mainnet-replay" as const, price: 2000, at: ago(0) };
  // The same comparison as the council (gap > limit); 2040 itself is a float hair over 2%.
  assert.equal(referenceRefusal("unichain-sepolia", replay, 2039.9, NOW), null);
  assert.match(referenceRefusal("unichain-sepolia", replay, 2041, NOW) ?? "", /2\.05% from the reference 2000\.00/);
  assert.match(referenceRefusal("unichain-sepolia", replay, 1950, NOW) ?? "", /possible manipulation/);
  assert.match(referenceRefusal("unichain-sepolia", replay, Number.NaN, NOW) ?? "", /possible manipulation/);
});

test("a Pyth reference stops being fresh at its publish time plus the age limit; the replay price does not age", () => {
  const at = ago(30);
  assert.equal(referenceNotAfter({ source: "pyth", price: 0.28, at }), Date.parse(at) + 60_000);
  assert.equal(
    referenceNotAfter({ source: "pyth", price: 0.28, at }, { maxDeviation: 0.02, maxAgeSec: 10 }),
    Date.parse(at) + 10_000,
  );
  assert.equal(referenceNotAfter({ source: "mainnet-replay", price: 2000, at: "2025-06-01T00:00:00Z" }), null);
  assert.equal(referenceNotAfter(null), null);
});
