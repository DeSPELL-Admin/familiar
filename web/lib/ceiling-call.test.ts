import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseAbi } from "viem";
import { ceilingCall, tierAfterCap } from "./ceiling-call.ts";

const VAULT = "0x77B75D2B3ff31f5E3Bf8FA9Eb878c1721B2794E1";

test("the cap goes to the vault as setTierCeiling", () => {
  const call = ceilingCall(VAULT, 1);
  assert.equal(call.to, VAULT);
  const { functionName, args } = decodeFunctionData({
    abi: parseAbi(["function setTierCeiling(uint8 newCeiling)"]),
    data: call.data,
  });
  assert.equal(functionName, "setTierCeiling");
  assert.deepEqual(args, [1]);
});

test("a cap outside 0..3 is refused before MetaMask", () => {
  assert.throws(() => ceilingCall(VAULT, 4 as never));
});

test("only a lowered cap below the tier pulls the tier down (FamiliarVault _setCeiling)", () => {
  assert.equal(tierAfterCap(3, 3, 1), 1);
  assert.equal(tierAfterCap(1, 2, 3), 1);
  assert.equal(tierAfterCap(2, 2, 2), 2);
  // Lowered, but still at or above the tier: the tier stays.
  assert.equal(tierAfterCap(1, 3, 2), 1);
  // The owner set Tier 3 above a cap of 1; raising the cap to 2 keeps Tier 3.
  assert.equal(tierAfterCap(3, 1, 2), 3);
});
