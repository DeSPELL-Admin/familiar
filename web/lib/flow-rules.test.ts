import assert from "node:assert/strict";
import { test } from "node:test";
import { isAmount } from "./deposit.ts";
import { POOLS } from "./pools.ts";
import { halfWidthOf, rangeAround } from "./range.ts";
import { parseRangeIntent } from "./range-intent.ts";
import { isStoredVault } from "./vault-store.ts";

test("'narrower' and 'wider' from Balanced move a preset on both pools at their real price decimals", () => {
  for (const p of POOLS) {
    const balanced = rangeAround(p.price, 0.05, p.priceDecimals);
    const read = halfWidthOf(balanced, p.price);
    const narrower = parseRangeIntent("narrower", read);
    assert.deepEqual(narrower, { kind: "preset", mode: "narrow", halfWidth: 0.03 }, p.id);
    assert.notDeepEqual(rangeAround(p.price, 0.03, p.priceDecimals), balanced, p.id);
    assert.deepEqual(parseRangeIntent("wider", read), { kind: "preset", mode: "wide", halfWidth: 0.1 }, p.id);
  }
});

test("isAmount accepts plain decimals and rejects negatives, words and blanks", () => {
  for (const ok of ["0.25", "500", ".5", "3.", " 12 "]) assert.ok(isAmount(ok), ok);
  for (const bad of ["", "-1", "abc", "1e3", "1,000", "0x10", "1.2.3"]) assert.ok(!isAmount(bad), bad);
});

test("isStoredVault drops entries missing fields the screens read", () => {
  const good = {
    id: "eth-usdc-abc",
    owner: "0xaaaa",
    poolId: "eth-usdc",
    preset: 2,
    tier: 0,
    amounts: [1, 2],
    range: { lo: 1, hi: 2 },
    agent: { address: "0x1", agentId: 1, registrations: [] },
  };
  assert.ok(isStoredVault(good));
  assert.ok(!isStoredVault({ ...good, owner: undefined }));
  assert.ok(!isStoredVault({ ...good, preset: 9 }));
  assert.ok(!isStoredVault({ ...good, range: null }));
  assert.ok(!isStoredVault(null));
});
