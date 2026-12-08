import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Connection, Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { SignatureRequest } from "./api-types.ts";
import { rejectRequest, requestTransaction, signRequest } from "./sign-request.ts";

const owner = Keypair.generate();
const mint = Keypair.generate();
const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

/** What the agent hands out: fee payer = owner, a second key (a new position's mint) already signed. */
function agentTx(payer = owner.publicKey): string {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: BLOCKHASH,
    instructions: [
      SystemProgram.createAccount({
        fromPubkey: payer,
        newAccountPubkey: mint.publicKey,
        lamports: 1,
        space: 0,
        programId: SystemProgram.programId,
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([mint]);
  return Buffer.from(tx.serialize()).toString("base64");
}

function request(o: Partial<SignatureRequest> = {}): SignatureRequest {
  return {
    id: "sig-1",
    vault: "Vau1t11111111111111111111111111111111111111",
    meeting: "m-1",
    job: "lp",
    choice: { kind: "move_range", candidate: "volume", lower: 0.83, upper: 0.89, widthChange: true },
    reason: "OverTierLimit",
    detail: "",
    sizeUsd: 408,
    limitUsd: 124,
    transaction: agentTx(),
    status: "pending",
    createdAt: "2026-12-08T00:00:00.000Z",
    signature: null,
    ...o,
  };
}

const signMessage = async (m: Uint8Array) => new Uint8Array(64).fill(m.length % 256);

describe("requestTransaction", () => {
  it("reads the agent's base64 transaction when the connected wallet pays for it", () => {
    const tx = requestTransaction(request(), owner.publicKey);
    assert.ok(tx.message.staticAccountKeys[0]?.equals(owner.publicKey));
  });

  it("refuses a transaction another key pays for, or none at all", () => {
    const other = Keypair.generate().publicKey;
    assert.throws(() => requestTransaction(request({ transaction: agentTx(other) }), owner.publicKey), /isn’t for/);
    assert.throws(() => requestTransaction(request({ transaction: null }), owner.publicKey), /hasn’t built/);
  });
});

describe("signRequest", () => {
  it("fetches the request fresh, keeps the mint's signature, sends, and tells the agent", async () => {
    const posts: { url: string; body: string; headers: Headers }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!init?.method) return Response.json(request());
      posts.push({ url, body: String(init.body), headers: new Headers(init.headers) });
      return Response.json(request({ status: "signed", signature: "SIG" }));
    };
    let sent: VersionedTransaction | null = null;
    const connection = {
      sendRawTransaction: async (raw: Uint8Array) => {
        sent = VersionedTransaction.deserialize(raw);
        return "SIG";
      },
      getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
    } as unknown as Connection;

    const out = await signRequest("sig-1", {
      connection,
      owner: owner.publicKey,
      signTransaction: async (tx) => {
        tx.sign([owner]);
        return tx;
      },
      signMessage,
      fetchImpl,
    });

    assert.equal(out.status, "signed");
    const tx = sent as VersionedTransaction | null;
    assert.ok(tx);
    assert.equal(tx.signatures.filter((s) => s.some((b) => b !== 0)).length, 2, "owner and mint signatures");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, "/api/agent/signatures/sig-1");
    assert.deepEqual(JSON.parse(posts[0]?.body ?? ""), { status: "signed", signature: "SIG" });
    assert.equal(posts[0]?.headers.get("x-familiar-owner"), owner.publicKey.toBase58());
  });

  it("sends nothing and tells nobody when the owner cancels in Phantom", async () => {
    let posted = false;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if (init?.method) posted = true;
      return Response.json(request());
    };
    const connection = {
      sendRawTransaction: async () => assert.fail("nothing is sent"),
    } as unknown as Connection;
    const out = await signRequest("sig-1", {
      connection,
      owner: owner.publicKey,
      signTransaction: async () => {
        throw Object.assign(new Error("User rejected the request."), { name: "WalletSignTransactionError" });
      },
      signMessage,
      fetchImpl,
    });
    assert.deepEqual(out, { status: "cancelled" });
    assert.equal(posted, false);
  });

  it("stops on a request that is no longer pending", async () => {
    const fetchImpl: typeof fetch = async () => Response.json(request({ status: "expired" }));
    await assert.rejects(
      signRequest("sig-1", {
        connection: {} as Connection,
        owner: owner.publicKey,
        signTransaction: async (t) => t,
        signMessage,
        fetchImpl,
      }),
      /already expired/,
    );
  });
});

describe("rejectRequest", () => {
  it("posts the owner-signed rejection", async () => {
    let body = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      body = String(init?.body);
      return Response.json(request({ status: "rejected" }));
    };
    const r = await rejectRequest("sig-1", owner.publicKey, signMessage, fetchImpl);
    assert.equal(r.status, "rejected");
    assert.deepEqual(JSON.parse(body), { status: "rejected" });
  });
});
