import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  decodeOwnerSession,
  encodeOwnerSession,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  OWNER_SESSION_MAX_SECONDS,
  type OwnerSession,
  OwnerSessionError,
  type OwnerSessionFailure,
  ownerSessionTypedData,
  verifyOwnerSession,
} from "./index.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const NOW_S = NOW / 1000;
const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const VAULT: Hex = privateKeyToAccount(generatePrivateKey()).address;

async function sign(session: OwnerSession, by = owner): Promise<string> {
  const signature = await by.signTypedData(ownerSessionTypedData(session));
  return encodeOwnerSession({ ...session, signature });
}

const session = (over: Partial<OwnerSession> = {}): OwnerSession => ({
  ...newOwnerSession(owner.address, "hedera-testnet", VAULT, NOW),
  ...over,
});

/** readOwner that answers `who` and counts its calls. */
function chain(who: Hex | null = owner.address) {
  const calls: [string, Hex][] = [];
  return {
    calls,
    readOwner: async (chainKey: string, vault: Hex) => {
      calls.push([chainKey, vault]);
      return who;
    },
  };
}

async function refused(promise: Promise<unknown>, reason: OwnerSessionFailure, status: 401 | 403) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof OwnerSessionError, String(error));
    assert.equal(error.reason, reason);
    assert.equal(error.status, status);
    return true;
  });
}

test("the typed data binds the vault's chain id and address, fields in the agreed order", () => {
  const data = ownerSessionTypedData(session());
  assert.deepEqual(data.domain, { name: "Familiar", version: "1", chainId: 296, verifyingContract: VAULT });
  assert.equal(data.primaryType, "OwnerSession");
  assert.deepEqual(
    data.types.OwnerSession.map((f) => `${f.type} ${f.name}`),
    ["address owner", "string chain", "address vault", "uint256 issuedAt", "uint256 expiresAt"],
  );
  assert.deepEqual(data.message, {
    owner: owner.address,
    chain: "hedera-testnet",
    vault: VAULT,
    issuedAt: BigInt(NOW_S),
    expiresAt: BigInt(NOW_S + 86_400),
  });
  assert.equal(ownerSessionTypedData(session({ chain: "unichain-sepolia" })).domain.chainId, 1301);
  assert.equal(OWNER_SESSION_HEADER, "x-familiar-session");
});

test("a header decodes back to the session it encodes, as base64url without padding", async () => {
  const header = await sign(session({ vault: VAULT.toLowerCase() as Hex }));
  assert.match(header, /^[A-Za-z0-9_-]+$/);
  const decoded = decodeOwnerSession(header);
  assert.equal(decoded.vault, VAULT, "addresses come back checksummed");
  assert.equal(decoded.owner, owner.address);
  assert.equal(decoded.issuedAt, NOW_S);
  assert.equal(decoded.expiresAt, NOW_S + OWNER_SESSION_MAX_SECONDS);
  assert.match(decoded.signature, /^0x[0-9a-f]{130}$/);
});

test("a missing header is 401 missing; a broken one is 401 malformed", async () => {
  for (const header of [undefined, null, ""]) assert.throws(() => decodeOwnerSession(header), /missing/);
  const good = await sign(session());
  const json = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  const fields = JSON.parse(atob(good.replace(/-/g, "+").replace(/_/g, "/")));
  const broken = [
    [good, good],
    `${good}!`,
    "not+base64/url",
    btoa("not json").replace(/=+$/, ""),
    json([fields]),
    json({ ...fields, owner: "0x1234" }),
    json({ ...fields, vault: 7 }),
    json({ ...fields, chain: "ethereum" }),
    json({ ...fields, issuedAt: "1764849600" }),
    json({ ...fields, expiresAt: 1.5 }),
    json({ ...fields, expiresAt: -1 }),
    json({ ...fields, signature: "0x1234" }),
    json({ ...fields, signature: `0x${"zz".repeat(65)}` }),
    "A".repeat(2049),
  ];
  for (const header of broken) {
    await refused(verifyOwnerSession(header, { ...chain(), now: NOW }), "malformed", 401);
  }
  await refused(verifyOwnerSession(undefined, { ...chain(), now: NOW }), "missing", 401);
});

test("the vault's owner's session holds, and the vault's on-chain owner is read once", async () => {
  const reads = chain(owner.address.toLowerCase() as Hex);
  const verified = await verifyOwnerSession(await sign(session()), { ...reads, now: NOW });
  assert.deepEqual(verified, session());
  assert.deepEqual(reads.calls, [["hedera-testnet", VAULT]]);
});

test("a session someone else signed, or one changed after signing, is 403 and reads no chain", async () => {
  const reads = chain();
  await refused(verifyOwnerSession(await sign(session(), stranger), { ...reads, now: NOW }), "not_owner", 403);

  const header = await sign(session());
  const fields = JSON.parse(atob(header.replace(/-/g, "+").replace(/_/g, "/")));
  const json = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  for (const changed of [
    { expiresAt: fields.expiresAt - 1 },
    { vault: stranger.address },
    { chain: "unichain-sepolia" },
    { owner: stranger.address },
  ]) {
    await refused(verifyOwnerSession(json({ ...fields, ...changed }), { ...reads, now: NOW }), "not_owner", 403);
  }

  // Signed for the same vault on another chain id: the domain differs, so the signer does not recover.
  const typed = ownerSessionTypedData(session());
  const signature = await owner.signTypedData({ ...typed, domain: { ...typed.domain, chainId: 1301 } });
  const otherChain = encodeOwnerSession({ ...session(), signature });
  await refused(verifyOwnerSession(otherChain, { ...reads, now: NOW }), "not_owner", 403);
  assert.equal(reads.calls.length, 0);
});

test("a signer who does not own the vault on chain is 403", async () => {
  const header = await sign(session());
  await refused(verifyOwnerSession(header, { ...chain(stranger.address), now: NOW }), "not_owner", 403);
  await refused(verifyOwnerSession(header, { ...chain(null), now: NOW }), "not_owner", 403);
});

test("a session holds from at most 5 minutes ahead until it expires, for at most 24 hours", async () => {
  const at = (s: number) => ({ ...chain(), now: s * 1000 });
  const header = await sign(session());
  await verifyOwnerSession(header, at(NOW_S + 86_399));
  await refused(verifyOwnerSession(header, at(NOW_S + 86_400)), "expired", 403);

  await verifyOwnerSession(header, at(NOW_S - 300));
  await refused(verifyOwnerSession(header, at(NOW_S - 301)), "not_yet_valid", 403);

  const long = await sign(session({ expiresAt: NOW_S + 86_401 }));
  await refused(verifyOwnerSession(long, at(NOW_S)), "too_long", 403);
  const backwards = await sign(session({ issuedAt: NOW_S + 60, expiresAt: NOW_S + 30 }));
  await refused(verifyOwnerSession(backwards, at(NOW_S)), "too_long", 403);
});
