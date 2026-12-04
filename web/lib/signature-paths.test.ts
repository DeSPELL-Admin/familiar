import assert from "node:assert/strict";
import { test } from "node:test";
import { signatureTarget } from "./signature-paths.ts";

const ID = "sig_0f8fad5b-d9cb-469f-a165-70867728950e";
const none = new URLSearchParams();

test("the list needs one vault: chain and vault, GET only", () => {
  const q = new URLSearchParams({ chain: "unichain-sepolia", vault: "0xabc", extra: "1" });
  assert.equal(signatureTarget("GET", [], q), "/signatures?chain=unichain-sepolia&vault=0xabc");
  assert.equal(signatureTarget("GET", [], none), null);
  assert.equal(signatureTarget("GET", [], new URLSearchParams({ chain: "unichain-sepolia" })), null);
  assert.equal(signatureTarget("POST", [], q), null);
});

test("one request: read it, sign it, reject it, shrink it", () => {
  assert.equal(signatureTarget("GET", [ID], none), `/signatures/${ID}`);
  assert.equal(signatureTarget("POST", [ID], none), `/signatures/${ID}`);
  assert.equal(signatureTarget("POST", [ID, "reject"], none), `/signatures/${ID}/reject`);
  assert.equal(signatureTarget("GET", [ID, "fit"], none), `/signatures/${ID}/fit`);
  assert.equal(signatureTarget("POST", [ID, "fit"], none), `/signatures/${ID}/fit`);
});

test("anything else stays out: other ids, actions, methods and deeper paths", () => {
  assert.equal(signatureTarget("GET", [ID, "reject"], none), null);
  assert.equal(signatureTarget("POST", [ID, "tier"], none), null);
  assert.equal(signatureTarget("POST", [ID, "constructor"], none), null);
  assert.equal(signatureTarget("GET", [ID, "fit", "x"], none), null);
  assert.equal(signatureTarget("GET", ["..", "scorer"], none), null);
  assert.equal(signatureTarget("GET", ["sig_1"], none), null);
  assert.equal(signatureTarget("GET", [`${ID}/../../health`], none), null);
  assert.equal(signatureTarget("GET", [ID.toUpperCase()], none), null);
});
