import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OWNER_SESSION_HEADER } from "@familiar/shared";
import { forward, forwardPost, ownerSessionOf, readSmall, waitMs } from "./server-forward.ts";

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

test("the owner's session goes on to the server, in its shape only; no other header of the page's does", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = process.env.SERVER_URL;
  process.env.SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const SESSION = "eyJvd25lciI6IjB4MTIzIn0";
    const from = (session: string | null) =>
      new Request("http://127.0.0.1:3415/api/signatures/x/reject", {
        method: "POST",
        body: "{}",
        headers: {
          "content-type": "application/json",
          cookie: "a=b",
          authorization: "Bearer page",
          ...(session !== null ? { [OWNER_SESSION_HEADER]: session } : {}),
        },
      });
    assert.deepEqual(ownerSessionOf(from(SESSION)), { [OWNER_SESSION_HEADER]: SESSION });
    for (const bad of [null, "", "not a session", "a".repeat(2049), "eyJ9.e30"]) {
      assert.deepEqual(ownerSessionOf(from(bad)), {}, String(bad));
    }

    assert.equal(
      (await forwardPost(`/signatures/${ID}/reject`, from(SESSION), ownerSessionOf(from(SESSION)))).status,
      200,
    );
    assert.equal((await forward("GET", `/signatures/${ID}/fit`, undefined, ownerSessionOf(from(SESSION)))).status, 200);
    // Without the caller choosing to pass it (the scorer's routes), the session stays behind.
    assert.equal((await forwardPost("/scorer/owner-tier", from(SESSION))).status, 200);
    assert.equal(seen.length, 3);
    assert.equal(seen[0]?.[OWNER_SESSION_HEADER], SESSION);
    assert.equal(seen[0]?.["content-type"], "application/json");
    assert.equal(seen[1]?.[OWNER_SESSION_HEADER], SESSION);
    assert.equal(seen[2]?.[OWNER_SESSION_HEADER], undefined);
    for (const headers of seen) {
      assert.equal(headers.cookie, undefined);
      assert.equal(headers.authorization, undefined);
    }
  } finally {
    if (before === undefined) delete process.env.SERVER_URL;
    else process.env.SERVER_URL = before;
    server.close();
  }
});
