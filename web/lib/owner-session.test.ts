import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { decodeOwnerSession, type Hex, OWNER_SESSION_MAX_SECONDS, verifyOwnerSession } from "@familiar/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  clearOwnerSession,
  encodeOwnerSession,
  newOwnerSession,
  type OwnerSession,
  ownerSession,
  ownerSessionSignRequest,
  storedOwnerSession,
  storeOwnerSession,
} from "./owner-session.ts";

const owner = privateKeyToAccount(generatePrivateKey());
const vault = "0x000000000000000000000000000000000000f00d" as const;
const T0 = Date.UTC(2026, 11, 4, 6, 0, 0);
const KEY = "familiar.owner-sessions.v1";
/** 65 bytes of hex: the shape of a signature, for entries whose signature is never checked here. */
const SIG = `0x${"11".repeat(65)}` as const;

/** The browser's localStorage, as far as this module uses it. */
let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
  };
});

/** MetaMask's eth_signTypedData_v4: takes the JSON with EIP712Domain spelled out (viem derives it from the domain). */
async function metamaskSign(json: string): Promise<Hex> {
  const { domain, types, primaryType, message } = JSON.parse(json);
  const { EIP712Domain, ...rest } = types;
  assert.deepEqual(
    EIP712Domain.map((f: { name: string }) => f.name),
    ["name", "version", "chainId", "verifyingContract"],
  );
  return owner.signTypedData({ domain, types: rest, primaryType, message });
}

test("a session signed from the MetaMask request passes the server's check (shared verifyOwnerSession)", async () => {
  const session = newOwnerSession(owner.address, "unichain-sepolia", vault, T0);
  const json = ownerSessionSignRequest(session);
  const typed = JSON.parse(json);
  assert.equal(typed.message.issuedAt, session.issuedAt, "times go to MetaMask as numbers");
  assert.equal(typed.domain.chainId, 1301);
  const header = encodeOwnerSession({ ...session, signature: await metamaskSign(json) });

  const checked = await verifyOwnerSession(header, { readOwner: async () => owner.address, now: T0 });
  assert.equal(checked.owner, owner.address);
  assert.equal(checked.vault, session.vault);
  assert.equal(checked.expiresAt - checked.issuedAt, OWNER_SESSION_MAX_SECONDS);
});

test("ownerSession signs once per vault and owner, then reuses the stored one until 10 minutes before it ends", async () => {
  let signs = 0;
  let now = T0;
  const sign = async (s: OwnerSession) => {
    signs++;
    return metamaskSign(ownerSessionSignRequest(s));
  };
  const first = await ownerSession("unichain-sepolia", vault, owner.address, sign, () => now);
  assert.equal(signs, 1);
  now = T0 + 60 * 60_000;
  const again = await ownerSession("unichain-sepolia", vault, owner.address, sign, () => now);
  assert.equal(signs, 1, "the stored session is used");
  assert.deepEqual(again, first);
  assert.deepEqual(decodeOwnerSession(encodeOwnerSession(again)), first);

  // Another chain's vault at the same address, or another owner, needs its own session.
  await ownerSession("hedera-testnet", vault, owner.address, sign, () => now);
  assert.equal(signs, 2);
  const other = privateKeyToAccount(generatePrivateKey()).address;
  assert.equal(storedOwnerSession("unichain-sepolia", vault, other, now), null);

  // Close to its end the session is signed again rather than sent and refused halfway.
  now = (first.expiresAt - 9 * 60) * 1000;
  const renewed = await ownerSession("unichain-sepolia", vault, owner.address, sign, () => now);
  assert.equal(signs, 3);
  assert.ok(renewed.expiresAt > first.expiresAt);
});

test("ownerSession: a refused signature stores nothing; expired sessions are dropped when another is stored", async () => {
  await assert.rejects(
    ownerSession(
      "unichain-sepolia",
      vault,
      owner.address,
      async () => {
        throw new Error("closed");
      },
      () => T0,
    ),
    /closed/,
  );
  assert.equal(storedOwnerSession("unichain-sepolia", vault, owner.address, T0), null);

  const old = newOwnerSession(owner.address, "unichain-sepolia", vault, T0, 60);
  storeOwnerSession({ ...old, signature: SIG }, T0);
  const fresh = newOwnerSession(owner.address, "hedera-testnet", vault, T0 + 120_000);
  storeOwnerSession({ ...fresh, signature: SIG }, T0 + 120_000);
  const kept = JSON.parse(store.get(KEY) ?? "{}");
  assert.deepEqual(Object.keys(kept), [`hedera-testnet:${vault}`]);
});

test("an edited or broken stored entry is ignored, never sent", () => {
  const good = { ...newOwnerSession(owner.address, "unichain-sepolia", vault, T0), signature: SIG };
  const key = `unichain-sepolia:${vault}`;
  const read = (entry: unknown) => {
    store.set(KEY, JSON.stringify({ [key]: entry }));
    return storedOwnerSession("unichain-sepolia", vault, owner.address, T0);
  };
  assert.deepEqual(read(good), good, "a well-formed entry is used");
  for (const [why, entry] of [
    ["fields missing", { owner: owner.address, signature: SIG, expiresAt: 9e9 }],
    ["short signature", { ...good, signature: "0x11" }],
    ["another chain under this key", { ...good, chain: "hedera-testnet" }],
    ["another vault under this key", { ...good, vault: "0x000000000000000000000000000000000000beef" }],
    ["longer than 24 hours", { ...good, expiresAt: good.issuedAt + OWNER_SESSION_MAX_SECONDS + 1 }],
    ["starts in the future", { ...good, issuedAt: good.issuedAt + 3600, expiresAt: good.expiresAt + 3600 }],
    ["not an object", "x"],
    ["null", null],
    ["non-latin text", { ...good, chain: "유니체인" }],
  ] as const) {
    assert.equal(read(entry), null, why);
  }
});

test("storing over a broken store: an array or broken entries are replaced, and the new session is kept", async () => {
  let signs = 0;
  const sign = async (s: OwnerSession) => {
    signs++;
    return metamaskSign(ownerSessionSignRequest(s));
  };
  for (const raw of ["[]", JSON.stringify({ stale: null, other: { expiresAt: "soon" } })]) {
    store.set(KEY, raw);
    signs = 0;
    await ownerSession("unichain-sepolia", vault, owner.address, sign, () => T0);
    await ownerSession("unichain-sepolia", vault, owner.address, sign, () => T0);
    assert.equal(signs, 1, `${raw}: signed once, then reused`);
    assert.deepEqual(Object.keys(JSON.parse(store.get(KEY) ?? "{}")), [`unichain-sepolia:${vault}`]);
  }
});

test("clearOwnerSession forgets only that vault's session", async () => {
  const sign = async (s: OwnerSession) => metamaskSign(ownerSessionSignRequest(s));
  await ownerSession("unichain-sepolia", vault, owner.address, sign, () => T0);
  await ownerSession("hedera-testnet", vault, owner.address, sign, () => T0);
  clearOwnerSession("unichain-sepolia", vault);
  assert.equal(storedOwnerSession("unichain-sepolia", vault, owner.address, T0), null);
  assert.ok(storedOwnerSession("hedera-testnet", vault, owner.address, T0));
});

test("a blocked or broken storage only means signing again", async () => {
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: () => "not json",
      setItem: () => {
        throw new Error("quota");
      },
    },
  };
  let signs = 0;
  const sign = async (s: OwnerSession) => {
    signs++;
    return metamaskSign(ownerSessionSignRequest(s));
  };
  await ownerSession("unichain-sepolia", vault, owner.address, sign, () => T0);
  await ownerSession("unichain-sepolia", vault, owner.address, sign, () => T0);
  assert.equal(signs, 2);
});
