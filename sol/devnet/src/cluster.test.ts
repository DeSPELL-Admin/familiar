import assert from "node:assert/strict";
import { test } from "node:test";
import { readFlags, resolveCluster, safeUrl } from "./cluster.ts";

test("safeUrl keeps only the origin, dropping keys in the path, query or userinfo", () => {
  assert.equal(safeUrl("https://devnet.helius-rpc.com/?api-key=secret"), "https://devnet.helius-rpc.com");
  assert.equal(safeUrl("https://user:pass@rpc.example.com/v2/secret"), "https://rpc.example.com");
  assert.equal(safeUrl("not a url"), "(invalid URL)");
});

test("clusters: localnet ports from SOL_RPC_PORT, devnet from its env or the public RPC", () => {
  assert.deepEqual(resolveCluster("localnet", { SOL_RPC_PORT: "9000" }), {
    name: "localnet",
    rpcUrl: "http://127.0.0.1:9000",
    wsUrl: "ws://127.0.0.1:9001",
  });
  assert.equal(resolveCluster("devnet", {}).wsUrl, "wss://api.devnet.solana.com");
});

test("flags read values and bare switches", () => {
  const flags = readFlags(["--cluster", "devnet", "--force", "--sol", "2"]);
  assert.equal(flags.get("cluster"), "devnet");
  assert.equal(flags.get("force"), "true");
  assert.equal(flags.get("sol"), "2");
});
