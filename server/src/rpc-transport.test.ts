import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom } from "viem";
import { fromLaggingNode, retryLaggingNode } from "./rpc-transport.ts";

/** A node that answers each call with the next of `answers` (an Error is thrown as a JSON-RPC error). */
function node(answers: Array<unknown | { code: number; message: string }>) {
  const calls: string[] = [];
  const waits: number[] = [];
  const provider = {
    async request({ method }: { method: string; params?: unknown }) {
      calls.push(method);
      const next = answers.shift();
      if (next && typeof next === "object" && "code" in next) throw next;
      return next;
    },
  };
  const client = createPublicClient({
    transport: retryLaggingNode(custom(provider), {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
  });
  return { client, calls, waits };
}

const blockNotFound = { code: -32001, message: "block not found" };
const beyondHead = { code: -32602, message: "block range extends beyond current head block" };

test("a read pinned to a block a lagging node does not have yet is asked again until a node has it", async () => {
  const { client, calls, waits } = node([blockNotFound, blockNotFound, "0x01"]);
  const result = await client.request({
    method: "eth_call",
    params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "0x10"],
  });
  assert.equal(result, "0x01");
  assert.deepEqual(calls, ["eth_call", "eth_call", "eth_call"]);
  assert.deepEqual(waits, [500, 1000]);
});

test("eth_getLogs past a lagging node's head, and a missing block by number, are asked again", async () => {
  const logs = node([beyondHead, []]);
  assert.deepEqual(
    await logs.client.request({ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x2" }] }),
    [],
  );
  assert.deepEqual(logs.calls, ["eth_getLogs", "eth_getLogs"]);

  const block = { number: "0x5", timestamp: "0x6" };
  const byNumber = node([null, block]);
  assert.deepEqual(await byNumber.client.request({ method: "eth_getBlockByNumber", params: ["0x5", false] }), block);
  assert.deepEqual(byNumber.calls, ["eth_getBlockByNumber", "eth_getBlockByNumber"]);

  // null for a tag, or from another method, is an answer, not a lagging node.
  const latest = node([null]);
  assert.equal(await latest.client.request({ method: "eth_getBlockByNumber", params: ["latest", false] }), null);
  assert.equal(latest.calls.length, 1);
  const receipt = node([null]);
  assert.equal(await receipt.client.request({ method: "eth_getTransactionReceipt", params: ["0xab"] }), null);
  assert.equal(receipt.calls.length, 1);
});

test("other errors are not asked again, and a node still behind after every wait fails the call", async () => {
  const reverted = node([{ code: -32000, message: "execution reverted" }]);
  await assert.rejects(
    reverted.client.request({
      method: "eth_call",
      params: [{ to: "0x0000000000000000000000000000000000000001" }, "latest"],
    }),
    /execution reverted/,
  );
  assert.equal(reverted.calls.length, 1);

  const behind = node([blockNotFound, blockNotFound, blockNotFound, blockNotFound, "0x01"]);
  await assert.rejects(
    behind.client.request({
      method: "eth_call",
      params: [{ to: "0x0000000000000000000000000000000000000001" }, "0x10"],
    }),
    (error: Error) => fromLaggingNode(error),
  );
  assert.equal(behind.calls.length, 4);
  assert.deepEqual(behind.waits, [500, 1000, 2000]);

  const missing = node([null, null, null, null]);
  assert.equal(await missing.client.request({ method: "eth_getBlockByNumber", params: ["0x5", false] }), null);
  assert.equal(missing.calls.length, 4);
});
