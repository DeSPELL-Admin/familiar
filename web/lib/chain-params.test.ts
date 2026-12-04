import assert from "node:assert/strict";
import { test } from "node:test";
import { addChainParams, isChainMissing, isUserRejection } from "./chain-params.ts";

test("Hedera Testnet is added as chain 296 with HBAR (18 decimals), Hashio and HashScan", () => {
  assert.deepEqual(addChainParams("hedera-testnet"), {
    chainId: "0x128",
    chainName: "Hedera Testnet",
    rpcUrls: ["https://testnet.hashio.io/api"],
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    blockExplorerUrls: ["https://hashscan.io/testnet"],
  });
});

test("Unichain Sepolia is added as chain 1301 with ETH and Uniscan", () => {
  const p = addChainParams("unichain-sepolia");
  assert.equal(p.chainId, "0x515");
  assert.deepEqual(p.rpcUrls, ["https://sepolia.unichain.org"]);
  assert.deepEqual(p.blockExplorerUrls, ["https://sepolia.uniscan.xyz"]);
  assert.equal(p.nativeCurrency.symbol, "ETH");
});

test("a missing chain is 4902, a wrapped 4902, or MetaMask's 'Unrecognized chain ID'", () => {
  assert.equal(isChainMissing({ code: 4902, message: 'Unrecognized chain ID "0x128".' }), true);
  assert.equal(isChainMissing({ code: -32603, data: { originalError: { code: 4902 } } }), true);
  assert.equal(isChainMissing({ code: -32603, message: 'Unrecognized chain ID "0x128". Try adding the chain' }), true);
  assert.equal(isChainMissing({ code: 4001, message: "User rejected the request." }), false);
  assert.equal(isChainMissing({ code: -32002, message: "Request already pending" }), false);
  assert.equal(isChainMissing(new Error("boom")), false);
  assert.equal(isChainMissing(null), false);
});

test("a rejection is code 4001 only", () => {
  assert.equal(isUserRejection({ code: 4001 }), true);
  assert.equal(isUserRejection({ code: 4902 }), false);
  assert.equal(isUserRejection("no"), false);
});
