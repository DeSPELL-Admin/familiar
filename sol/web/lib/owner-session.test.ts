import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import bs58 from "bs58";
import { verifyEd25519 } from "./owner-check.ts";
import { decodeSession, SESSION_SECONDS, sessionMessage } from "./owner-message.ts";
import { chatSession, clearSession, type SessionStore, storedSession } from "./owner-session.ts";

function memory(): SessionStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    address: bs58.encode(publicKey.export({ format: "der", type: "spki" }).subarray(12)),
    prompts: 0,
    async sign(message: Uint8Array) {
      this.prompts += 1;
      return new Uint8Array(sign(null, message, privateKey));
    },
  };
}

const VAULT = "Vau1t11111111111111111111111111111111111111";
const NOW = Date.parse("2026-12-10T06:00:00.000Z");

describe("chatSession", () => {
  it("signs once, then reuses the session until a few minutes before its end", async () => {
    const owner = wallet();
    const store = memory();
    let now = NOW;
    const o = {
      site: "Sol.Familiar.Test",
      vault: VAULT,
      owner: owner.address,
      sign: owner.sign.bind(owner),
      now: () => now,
      store,
    };
    const first = await chatSession(o);
    assert.equal(first.fresh, true);
    assert.equal(owner.prompts, 1);
    const s = decodeSession(first.header);
    assert.ok(typeof s !== "string");
    assert.equal(s.site, "sol.familiar.test");
    assert.equal(s.expiresAt - s.issuedAt, SESSION_SECONDS);
    // What Phantom signed is the message the server checks.
    assert.ok(
      verifyEd25519(new TextEncoder().encode(sessionMessage(s)), bs58.decode(s.signature), bs58.decode(owner.address)),
    );

    now = NOW + 50 * 60_000;
    assert.deepEqual(await chatSession(o), { header: first.header, fresh: false });
    assert.equal(owner.prompts, 1);
    now = NOW + 56 * 60_000; // inside the last five minutes
    const renewed = await chatSession(o);
    assert.equal(renewed.fresh, true);
    assert.equal(owner.prompts, 2);
  });

  it("keeps one session per vault and owner, and signs again after the server refused one", async () => {
    const owner = wallet();
    const other = wallet();
    const store = memory();
    const o = {
      site: "web.test",
      vault: VAULT,
      owner: owner.address,
      sign: owner.sign.bind(owner),
      now: () => NOW,
      store,
    };
    await chatSession(o);
    // Another account connected: the kept session is not its own.
    assert.equal(storedSession("web.test", VAULT, other.address, NOW, store), null);
    assert.equal(storedSession("other.test", VAULT, owner.address, NOW, store), null);
    assert.ok(storedSession("web.test", VAULT, owner.address, NOW, store));
    clearSession(VAULT, store);
    assert.equal(storedSession("web.test", VAULT, owner.address, NOW, store), null);
    assert.equal((await chatSession(o)).fresh, true);
  });

  it("ignores a kept entry that was edited or broken, and passes on the owner saying no", async () => {
    const owner = wallet();
    const store = memory();
    const o = {
      site: "web.test",
      vault: VAULT,
      owner: owner.address,
      sign: owner.sign.bind(owner),
      now: () => NOW,
      store,
    };
    await chatSession(o);
    const key = [...store.data.keys()][0] ?? "";
    const all = JSON.parse(store.data.get(key) ?? "{}");
    all[VAULT].expiresAt += 24 * 3600; // stretched past an hour
    store.data.set(key, JSON.stringify(all));
    assert.equal(storedSession("web.test", VAULT, owner.address, NOW, store), null);
    store.data.set(key, "not json");
    assert.equal(storedSession("web.test", VAULT, owner.address, NOW, store), null);
    await assert.rejects(
      chatSession({ ...o, sign: async () => Promise.reject(new Error("User rejected the request.")) }),
      /rejected/,
    );
  });
});
