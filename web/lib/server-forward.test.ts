import assert from "node:assert/strict";
import { test } from "node:test";
import { forwardPost, readSmall, waitMs } from "./server-forward.ts";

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

const post = (body: string, type: string | null) =>
  new Request("http://127.0.0.1:3415/api/signatures/x", {
    method: "POST",
    body,
    ...(type ? { headers: { "content-type": type } } : {}),
  });

test("a POST from the page goes on only as JSON: a plain form or text post (no CORS preflight) stops with 415", async () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", null]) {
    const res = await forwardPost("/signatures/x/reject", post("{}", type));
    assert.equal(res.status, 415, String(type));
  }
});

test("a body over 4 KiB stops with 413, counted in bytes and read no further than the limit", async () => {
  assert.equal((await forwardPost("/signatures/x", post("a".repeat(4097), "application/json"))).status, 413);
  // 1,400 characters, 4,200 bytes: over the limit though its string length is not.
  assert.equal(
    (await forwardPost("/signatures/x", post("한".repeat(1400), "application/json; charset=utf-8"))).status,
    413,
  );
  assert.equal(await readSmall(post("a".repeat(4096), "application/json")), "a".repeat(4096));
  assert.equal(await readSmall(post("", "application/json")), "");
});
