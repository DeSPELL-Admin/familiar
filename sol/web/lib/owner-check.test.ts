import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import bs58 from "bs58";
import { forwardWrite } from "./agent-proxy.ts";
import { bodyHash, walletOwnerCheck } from "./owner-check.ts";
import { OWNER_HEADER, ownerMessage, SIGNATURE_HEADER, SIGNED_AT_HEADER } from "./owner-message.ts";

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return {
    address: bs58.encode(raw),
    sign: (message: string) => bs58.encode(sign(null, Buffer.from(message), privateKey)),
  };
}

const owner = wallet();
const stranger = wallet();
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const VAULT = "Vau1t11111111111111111111111111111111111111";

const lookups = {
  vaultOf: async (path: string) =>
    path === `/vaults/${VAULT}/meetings` || path === "/signatures/req-1" ? VAULT : null,
  ownerOf: async (vault: string) => (vault === VAULT ? owner.address : null),
};

function request(
  path: string,
  body: string,
  o: { by?: ReturnType<typeof wallet>; as?: string; at?: number; tamper?: string } = {},
): Request {
  const by = o.by ?? owner;
  const signedAt = new Date(o.at ?? NOW - 5000).toISOString();
  const signature = by.sign(ownerMessage(path, bodyHash(o.tamper ?? body), signedAt));
  return new Request(`http://web.test/api/agent${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://web.test",
      host: "web.test",
      [OWNER_HEADER]: o.as ?? by.address,
      [SIGNED_AT_HEADER]: signedAt,
      [SIGNATURE_HEADER]: signature,
    },
    body,
  });
}

const check = () => walletOwnerCheck(lookups, () => NOW);
const meetings = `/vaults/${VAULT}/meetings`;
const BODY = JSON.stringify({ reason: "owner" });

describe("walletOwnerCheck", () => {
  it("lets the vault's owner through with a fresh signature over this write", async () => {
    assert.equal(await check()(request(meetings, BODY), meetings, BODY), true);
    const answer = JSON.stringify({ status: "rejected" });
    assert.equal(await check()(request("/signatures/req-1", answer), "/signatures/req-1", answer), true);
  });

  it("refuses anyone else, even with a valid signature of their own", async () => {
    assert.equal(await check()(request(meetings, BODY, { by: stranger }), meetings, BODY), false);
  });

  it("refuses a signature that claims the owner's address but was made by another key", async () => {
    assert.equal(await check()(request(meetings, BODY, { by: stranger, as: owner.address }), meetings, BODY), false);
  });

  it("refuses a signature over a different body or another path", async () => {
    assert.equal(await check()(request(meetings, BODY, { tamper: "{}" }), meetings, BODY), false);
    const other = "/signatures/req-1";
    const req = request(meetings, BODY);
    assert.equal(await check()(req, other, BODY), false);
  });

  it("refuses an old or future-dated signature", async () => {
    assert.equal(await check()(request(meetings, BODY, { at: NOW - 121_000 }), meetings, BODY), false);
    assert.equal(await check()(request(meetings, BODY, { at: NOW + 60_000 }), meetings, BODY), false);
  });

  it("refuses the same signed request a second time", async () => {
    const once = check();
    const req = request(meetings, BODY);
    assert.equal(await once(req, meetings, BODY), true);
    assert.equal(await once(req.clone(), meetings, BODY), false);
  });

  it("lets only one of two copies sent at the same time through", async () => {
    const once = check();
    const req = request(meetings, BODY);
    const results = await Promise.all([once(req, meetings, BODY), once(req.clone(), meetings, BODY)]);
    assert.deepEqual(results.sort(), [false, true]);
  });

  it("refuses when the agent does not know the vault or the headers are missing", async () => {
    const path = "/vaults/Unknown1111111111111111111111111111111111111/meetings";
    assert.equal(await check()(request(path, BODY), path, BODY), false);
    const bare = new Request("http://web.test/x", { method: "POST", body: BODY });
    assert.equal(await check()(bare, meetings, BODY), false);
  });
});

describe("forwardWrite with the owner check", () => {
  const env = { SOL_AGENT_ADMIN_TOKEN: "t", SOL_AGENT_URL: "http://agent.test" };
  const agent: typeof fetch = async () => Response.json({ ok: true });

  it("passes the owner's write on to the agent and refuses a stranger's with 403", async () => {
    const ok = await forwardWrite(meetings, request(meetings, BODY), env, agent, check());
    assert.equal(ok.status, 200);
    const no = await forwardWrite(meetings, request(meetings, BODY, { by: stranger }), env, agent, check());
    assert.equal(no.status, 403);
  });
});
