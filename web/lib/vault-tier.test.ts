import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters } from "viem";
import { readVaultTier, shownTier } from "./vault-tier.ts";

const VAULT = "0x631f00000000000000000000000000000000e8e0";

test("the vault's tier comes from its tier() call", async () => {
  const calls: string[] = [];
  const tier = await readVaultTier(VAULT, async (call) => {
    calls.push(`${call.to}:${call.data}`);
    return encodeAbiParameters([{ type: "uint8" }], [0]);
  });
  assert.equal(tier, 0);
  // tier() selector
  assert.deepEqual(calls, [`${VAULT}:0x16f4d022`]);
});

test("a tier outside 0-3 is not shown", async () => {
  await assert.rejects(readVaultTier(VAULT, async () => encodeAbiParameters([{ type: "uint8" }], [7])));
});

test("the list shows the chain's tier once read, else the last one the vault page saw, else the first", () => {
  // Made at Tier 1, dropped to Tier 0 since: the chain's 0 wins.
  assert.equal(shownTier({ tier: 1 }, 0), 0);
  assert.equal(shownTier({ tier: 1, tierSeen: 2 }, 0), 0);
  // Before the chain answers: what the vault page saw last, then the tier it was made with.
  assert.equal(shownTier({ tier: 1, tierSeen: 0 }, undefined), 0);
  assert.equal(shownTier({ tier: 1 }, undefined), 1);
});
