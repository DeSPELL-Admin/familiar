import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
} from "@solana/kit";
import { DEMO_VAULT } from "./fake.ts";
import { type ConfirmRpc, confirmMemo, MemoUnconfirmedError, refused } from "./solana.ts";
import { setup } from "./test-helpers.ts";

const SIG = "5igMemo111";

function rpc(
  statuses: Array<ConfirmRpc["status"] extends (s: string) => Promise<infer R> ? R | Error : never>,
  valid = true,
) {
  let i = 0;
  return {
    calls: () => i,
    rpc: {
      async status() {
        const next = statuses[Math.min(i++, statuses.length - 1)];
        if (next instanceof Error) throw next;
        return next ?? null;
      },
      async blockhashValid() {
        return valid;
      },
    } satisfies ConfirmRpc,
  };
}

describe("Memo confirmation over HTTP", () => {
  it("returns once the signature is confirmed", async () => {
    const r = rpc([
      null,
      { err: null, confirmationStatus: "processed" },
      { err: null, confirmationStatus: "confirmed" },
    ]);
    await confirmMemo(r.rpc, SIG, "hash", { pollMs: 0 });
    assert.equal(r.calls(), 3);
  });

  it("a bad answer from the RPC (devnet's odd frame) is an unconfirmed memo, not a crash", async () => {
    const r = rpc([new SyntaxError("Unexpected token < in JSON at position 0")]);
    await assert.rejects(confirmMemo(r.rpc, SIG, "hash", { pollMs: 0 }), (e: unknown) => {
      assert.ok(e instanceof MemoUnconfirmedError);
      assert.equal(e.signature, SIG);
      return true;
    });
  });

  it("a memo that failed on chain is failed, also when kit decodes the error's numbers as bigint", async () => {
    const r = rpc([{ err: { InstructionError: [0n, { Custom: 1n }] }, confirmationStatus: "confirmed" }]);
    await assert.rejects(confirmMemo(r.rpc, SIG, "hash", { pollMs: 0 }), (e: unknown) => {
      assert.ok(!(e instanceof MemoUnconfirmedError), String(e));
      assert.match(String(e), /failed on chain: \{"InstructionError":\["0",\{"Custom":"1"\}\]\}/);
      return true;
    });
  });

  it("an expired blockhash with nothing landed is a failed memo (no signature kept)", async () => {
    const r = rpc([null], false);
    await assert.rejects(confirmMemo(r.rpc, SIG, "hash", { pollMs: 0 }), (e: unknown) => {
      assert.ok(!(e instanceof MemoUnconfirmedError));
      assert.match(String(e), /expired/);
      return true;
    });
  });

  it("seen at processed when the blockhash expires is unconfirmed (it may still land), not failed", async () => {
    const r = rpc([{ err: null, confirmationStatus: "processed" }], false);
    await assert.rejects(confirmMemo(r.rpc, SIG, "hash", { pollMs: 0 }), MemoUnconfirmedError);
  });

  it("a send the RPC refused (preflight failed: no SOL for the fee) was not sent; a transport error may have been", () => {
    const preflight = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
      accounts: null,
      innerInstructions: null,
      loadedAccountsDataSize: null,
      logs: null,
      replacementBlockhash: null,
      returnData: null,
      unitsConsumed: null,
      err: "InsufficientFundsForFee",
    } as never);
    assert.equal(refused(preflight), true);
    const http = new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
      headers: new Headers(),
      message: "Bad Gateway",
      statusCode: 502,
    } as never);
    assert.equal(refused(http), false);
    assert.equal(refused(new SyntaxError("Unexpected token")), false);
  });

  it("no answer in time is unconfirmed", async () => {
    let t = 0;
    const r = rpc([null]);
    await assert.rejects(
      confirmMemo(r.rpc, SIG, "hash", { pollMs: 0, timeoutMs: 10, now: () => (t += 6) }),
      MemoUnconfirmedError,
    );
  });

  it("a meeting whose Memo confirmation fails is kept as unconfirmed, sent once, and the next meeting goes on", async () => {
    const sent: string[] = [];
    let fail = true;
    const t = setup({
      memoWriter: {
        async write(text) {
          sent.push(text);
          if (fail) throw new MemoUnconfirmedError(`Sig${sent.length}`, "Unexpected token in JSON");
          return { signature: `Sig${sent.length}` };
        },
      },
    });
    const first = await t.meet();
    assert.equal(first.memo?.signature, "Sig1");
    assert.equal(first.memo?.unconfirmed, true);
    assert.equal(t.agent.store.meetingsOf(DEMO_VAULT).length, 1);
    assert.equal(sent.filter((s) => s.includes(" meeting #1 ")).length, 1, "the meeting's Memo is sent once");
    fail = false;
    t.clock.advance(60);
    const second = await t.meet();
    assert.equal(second.number, 2);
    assert.equal(second.memo?.unconfirmed, undefined);
    assert.notEqual(second.memo?.seq, first.memo?.seq);
  });
});
