import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Connection, Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { SignatureRequest } from "./api-types.ts";
import {
  approvePaper,
  expired,
  freshRequest,
  rejectRequest,
  requestText,
  requestTransaction,
  signedNote,
  signRequest,
} from "./sign-request.ts";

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
  it("asks the agent for a fresh transaction, keeps the mint's signature, sends, and tells the agent", async () => {
    const posts: { url: string; body: string; headers: Headers }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/tx")) {
        assert.equal(init?.method, "POST");
        assert.equal(init?.body, "{}");
        return Response.json(request());
      }
      posts.push({ url, body: String(init?.body), headers: new Headers(init?.headers) });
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
    const fetchImpl: typeof fetch = async (input) => {
      if (!String(input).endsWith("/tx")) posted = true;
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

  it("sends nothing when the transaction ran out while Phantom was open", async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json(request({ transactionExpiresAt: "2026-12-08T00:01:00.000Z" }));
    const connection = { sendRawTransaction: async () => assert.fail("nothing is sent") } as unknown as Connection;
    await assert.rejects(
      signRequest("sig-1", {
        connection,
        owner: owner.publicKey,
        signTransaction: async (t) => t,
        signMessage,
        fetchImpl,
        now: () => Date.parse("2026-12-08T00:01:30.000Z"),
      }),
      /ran out while it waited in Phantom/,
    );
  });

  it("words devnet's expired blockhash the same way", async () => {
    const fetchImpl: typeof fetch = async () => Response.json(request());
    const connection = {
      sendRawTransaction: async () => {
        throw new Error("Transaction simulation failed: Blockhash not found");
      },
    } as unknown as Connection;
    await assert.rejects(
      signRequest("sig-1", {
        connection,
        owner: owner.publicKey,
        signTransaction: async (t) => t,
        signMessage,
        fetchImpl,
      }),
      /ran out while it waited in Phantom/,
    );
  });
});

describe("freshRequest", () => {
  const answer = (status: number, body: object) => (async () => Response.json(body, { status })) as typeof fetch;

  it("says why there is nothing to sign", async () => {
    await assert.rejects(freshRequest("sig-1", answer(404, { error: "no signature request sig-1" })), /no longer has/);
    await assert.rejects(
      freshRequest("sig-1", answer(409, { error: "request sig-1 is already signed" })),
      /Nothing to sign: request sig-1 is already signed/,
    );
    await assert.rejects(
      freshRequest(
        "sig-1",
        answer(502, { error: "the owner's transaction could not be built: this agent key is not the vault's agent" }),
      ),
      /couldn’t build the transaction: this agent key is not the vault's agent/,
    );
    await assert.rejects(
      freshRequest("sig-1", answer(502, { error: "agent_unavailable", reason: "the agent is unreachable" })),
      /can’t be reached/,
    );
    await assert.rejects(freshRequest("sig-1", answer(429, { error: "too_soon" })), /just built/);
  });

  it("knows when a transaction has run out", () => {
    const r = request({ transactionExpiresAt: "2026-12-08T00:01:00.000Z" });
    assert.equal(expired(r, Date.parse("2026-12-08T00:00:30.000Z")), false);
    assert.equal(expired(r, Date.parse("2026-12-08T00:00:56.000Z")), true, "inside the send margin");
    assert.equal(expired(request({ transactionExpiresAt: null }), Date.parse("2030-01-01")), false);
  });
});

describe("approvePaper", () => {
  it("posts an owner-signed approval with no transaction signature", async () => {
    let body = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      body = String(init?.body);
      return Response.json(request({ job: "hedge", status: "signed" }));
    };
    const r = await approvePaper("sig-1", owner.publicKey, signMessage, fetchImpl);
    assert.equal(r.status, "signed");
    assert.deepEqual(JSON.parse(body), { status: "signed" });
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

describe("requestText", () => {
  it("says what became of a meeting line's signature request", () => {
    assert.equal(requestText(undefined), null);
    assert.equal(requestText(request()), "waiting for your signature");
    assert.match(
      requestText(request({ status: "signed", signedAt: "2026-12-09T03:45:00.000Z" })) ?? "",
      /^signed Dec 9/,
    );
    assert.equal(requestText(request({ status: "signed", signedAt: null })), "signed");
    assert.equal(requestText(request({ status: "expired" })), "expired unsigned");
  });
});

describe("signedNote (DES-1037)", () => {
  const SIG = "3J9qFd4ebZJ8pQKrcNAxiwBHBa2w6iTmHGjTLM2H8EWXd6k1K4H6vtEZJNxGELEAS4qp1Ybz7xH2c9mV3nKdW8rT";

  it("says it was sent and links the transaction by a short label, not its URL in the text", () => {
    const note = signedNote(SIG, "https://api.devnet.solana.com");
    assert.equal(note.text, "Signed and sent on devnet.");
    assert.doesNotMatch(note.text, /https?:|explorer/i, "a URL has no spaces, so it ran out of the card");
    assert.equal(note.link?.url, `https://explorer.solana.com/tx/${SIG}?cluster=devnet`);
    assert.equal(note.link?.label, "3J9q…W8rT on Solana Explorer");
  });

  it("links a local validator's transaction to the explorer's custom cluster", () => {
    const note = signedNote(SIG, "http://127.0.0.1:8899");
    assert.match(note.link?.url ?? "", /cluster=custom&customUrl=http%3A%2F%2F127\.0\.0\.1%3A8899$/);
  });
});

