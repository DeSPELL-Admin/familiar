import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAIN_KEYS, CHAINS, chainByChainId } from "./index.ts";

test("both chains are defined with their EVM chain ids", () => {
  assert.deepEqual(CHAIN_KEYS, ["unichain-sepolia", "hedera-testnet"]);
  assert.equal(CHAINS["unichain-sepolia"].chainId, 1301);
  assert.equal(CHAINS["hedera-testnet"].chainId, 296);
});

test("each chain key matches its record", () => {
  for (const key of CHAIN_KEYS) {
    assert.equal(CHAINS[key].key, key);
  }
});

test("reference price source follows dec-2026-12-03-020", () => {
  assert.equal(CHAINS["hedera-testnet"].referencePrice, "chainlink");
  assert.equal(CHAINS["unichain-sepolia"].referencePrice, "mainnet-replay");
});

test("chainByChainId finds known chains and rejects unknown ones", () => {
  assert.equal(chainByChainId(296)?.key, "hedera-testnet");
  assert.equal(chainByChainId(1), undefined);
});
