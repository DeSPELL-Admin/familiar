import assert from "node:assert/strict";
import { test } from "node:test";
import { moveTarget } from "./move-paths.ts";

const q = (x: Record<string, string>) => new URLSearchParams(x);
const VAULT = "0x00000000000000000000000000000000000000aa";

test("the plan: chain and vault, with both edges or neither; the move: a POST to the root", () => {
  assert.equal(
    moveTarget("GET", ["plan"], q({ chain: "hedera-testnet", vault: VAULT, extra: "1" })),
    `/moves/plan?chain=hedera-testnet&vault=${VAULT}`,
  );
  assert.equal(
    moveTarget("GET", ["plan"], q({ chain: "hedera-testnet", vault: VAULT, tickLower: "-120", tickUpper: "29960" })),
    `/moves/plan?chain=hedera-testnet&vault=${VAULT}&tickLower=-120&tickUpper=29960`,
  );
  assert.equal(moveTarget("POST", [], q({})), "/moves");
});

test("anything else stays out", () => {
  assert.equal(moveTarget("GET", [], q({})), null, "no list");
  assert.equal(moveTarget("POST", ["plan"], q({})), null);
  assert.equal(moveTarget("GET", ["plan"], q({ chain: "hedera-testnet" })), null, "no vault");
  assert.equal(moveTarget("GET", ["plan"], q({ chain: "hedera-testnet", vault: VAULT, tickLower: "1" })), null);
  assert.equal(
    moveTarget("GET", ["plan"], q({ chain: "hedera-testnet", vault: VAULT, tickLower: "1.5", tickUpper: "9" })),
    null,
    "whole ticks only",
  );
  assert.equal(
    moveTarget("GET", ["plan"], q({ chain: "hedera-testnet", vault: VAULT, tickLower: "1&x=2", tickUpper: "9" })),
    null,
  );
  assert.equal(moveTarget("GET", ["plan", "x"], q({ chain: "hedera-testnet", vault: VAULT })), null);
  assert.equal(moveTarget("POST", ["..", "signatures"], q({})), null);
});
