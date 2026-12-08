import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalJson, explorerTx, MEMO_MAX_BYTES, MemoLog, memoText, recordHash } from "./memo.ts";

describe("memo log", () => {
  it("hashes records independent of key order", () => {
    assert.equal(recordHash({ a: 1, b: [1, { d: 2, c: 3 }] }), recordHash({ b: [1, { c: 3, d: 2 }], a: 1 }));
    assert.equal(canonicalJson({ b: 1, a: undefined }), '{"b":1}');
  });

  it("keeps memo text under the byte limit", () => {
    const text = memoText("meeting", 214, "ab".repeat(16), "é".repeat(1000));
    assert.ok(Buffer.byteLength(text) <= MEMO_MAX_BYTES);
    assert.ok(text.endsWith("…"));
  });

  it("links to Solana Explorer on devnet and on a local validator", () => {
    assert.equal(explorerTx("SIG", "devnet"), "https://explorer.solana.com/tx/SIG?cluster=devnet");
    assert.equal(
      explorerTx("SIG", { custom: "http://127.0.0.1:8931" }),
      "https://explorer.solana.com/tx/SIG?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8931",
    );
  });

  it("numbers entries in order and keeps a failed send off-chain with its error", async () => {
    let calls = 0;
    const log = new MemoLog({
      writer: {
        async write() {
          calls++;
          if (calls === 2) throw new Error("rpc down");
          return { signature: `S${calls}` };
        },
      },
      cluster: "devnet",
      now: () => "2026-12-08T13:00:00.000Z",
    });
    const [a, b, c] = await Promise.all([
      log.write("meeting", "v", { n: 1 }, "one"),
      log.write("tier", "v", { n: 2 }, "two"),
      log.write("meeting", "w", { n: 3 }, "three"),
    ]);
    assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3]);
    assert.equal(a.signature, "S1");
    assert.equal(b.signature, null);
    assert.equal(b.error, "rpc down");
    assert.equal(c.explorer, "https://explorer.solana.com/tx/S3?cluster=devnet");
    assert.equal(log.forVault("v").length, 2);
  });
});

describe("config", () => {
  it("never puts RPC credentials in an Explorer link or a log line", async () => {
    const { hostOf, loadConfig } = await import("./config.ts");
    const config = loadConfig({
      SOL_AGENT_CLUSTER: "localnet",
      SOL_AGENT_RPC_URL: "http://user:pw@127.0.0.1:8931/path?api-key=abc#x",
      SOL_AGENT_PRIVATE_KEY: "not-read-here",
    });
    assert.deepEqual(config.solana?.cluster, { custom: "http://127.0.0.1:8931/path" });
    assert.equal(hostOf("https://rpc.example.com/v2/abc?api-key=abc"), "https://rpc.example.com");
  });

  it("refuses mainnet", async () => {
    const { loadConfig } = await import("./config.ts");
    assert.throws(() => loadConfig({ SOL_AGENT_CLUSTER: "mainnet-beta" }), /never runs on mainnet/);
  });
});
