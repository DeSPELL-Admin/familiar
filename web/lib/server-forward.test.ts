import assert from "node:assert/strict";
import { test } from "node:test";
import { waitMs } from "./server-forward.ts";

const ID = "sig_0f8fad5b-d9cb-469f-a165-70867728950e";

test("reads of the server's records are quick; reads that go to the chain and every send wait longer", () => {
  assert.equal(waitMs("GET", "/signatures?chain=unichain-sepolia&vault=0xabc"), 8000);
  assert.equal(waitMs("GET", `/signatures/${ID}`), 8000);
  assert.equal(waitMs("GET", `/signatures/${ID}/fit`), 30_000);
  assert.equal(waitMs("GET", "/scorer/raise?chain=hedera-testnet&vault=0xabc&tier=3"), 30_000);
  assert.equal(waitMs("GET", "/scorer/raised"), 8000);
  assert.equal(waitMs("POST", `/signatures/${ID}`), 60_000);
  assert.equal(waitMs("POST", "/scorer/owner-tier"), 60_000);
});
