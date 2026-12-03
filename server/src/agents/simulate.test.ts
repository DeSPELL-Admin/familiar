import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionData,
  encodeFunctionResult,
} from "viem";
import { hookRevert } from "./fake.ts";
import type { MoveIntent } from "./ports.ts";
import { decodeRevert, FAMILIAR_ERRORS } from "./revert.ts";
import { chainSimulator, VAULT_MOVE_ABI } from "./simulate.ts";

const VAULT = "0x000000000000000000000000000000000000fa01";
const AGENT = "0x00000000000000000000000000000000000000b2";
const intent: MoveIntent = {
  chain: "unichain-sepolia",
  vault: VAULT,
  from: AGENT,
  to: { tickLower: -197_280, tickUpper: -196_320 },
  swap: { zeroForOne: true, amountIn: "0", amountUsd: 512 },
};
const encodeMove = (i: MoveIntent) => ({ to: i.vault, data: `0x1234${(i.to.tickLower >>> 0).toString(16)}` as const });

function client(respond: (params: { from?: string; to?: string; data?: string }) => unknown) {
  const seen: unknown[] = [];
  const c = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          if (method !== "eth_call") throw new Error(`unexpected ${method}`);
          const [call] = params as [{ from?: string; to?: string; data?: string }];
          seen.push(call);
          return respond(call);
        },
      },
      { retryCount: 0 },
    ),
  });
  return { c, seen };
}

test("the move is prepared once, and exactly those bytes are sent with eth_call from the agent wallet", async () => {
  const { c, seen } = client(() => "0x");
  const sim = chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove });
  const move = await sim.prepare(intent);
  assert.deepEqual(move, { intent, to: VAULT, data: encodeMove(intent).data, value: "0" });
  const result = await sim.simulate(move);
  assert.deepEqual(result, { ok: true, gasUsed: null });
  const call = seen[0] as { from: string; to: string; data: string };
  assert.equal(call.from.toLowerCase(), AGENT);
  assert.equal(call.to.toLowerCase(), VAULT);
  assert.equal(call.data, encodeMove(intent).data);
});

test("a revert comes back as data and decodes to the hook's limit error", async () => {
  const data = hookRevert("MoveWidthExceeded", [1200n, 960n]);
  const { c } = client(() => {
    throw Object.assign(new Error("execution reverted"), { code: 3, data });
  });
  const sim = chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove });
  const result = await sim.simulate(await sim.prepare(intent));
  assert.deepEqual(result, { ok: false, data });
  assert.equal(
    decodeRevert(data).reason,
    "Hook blocked the move (beforeAddLiquidity): The range would shift 1200 ticks; this tier allows 960 ticks per move",
  );
});

test("an RPC failure is not mistaken for a revert", async () => {
  const { c } = client(() => {
    throw new Error("connection refused");
  });
  const sim = chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove });
  await assert.rejects(sim.simulate(await sim.prepare(intent)));
  const none = chainSimulator({ clients: {}, encodeMove });
  await assert.rejects(none.simulate(await none.prepare(intent)), /no RPC client for unichain-sepolia/);
});

test("the vault's preview gets the same MoveRequest the move carries, and its answer is decoded", async () => {
  const request = {
    tickLower: -197_280,
    tickUpper: -196_320,
    swap: { zeroForOne: true, amountIn: 5n * 10n ** 17n, minAmountOut: 1_400_000_000n },
    minSqrtPriceX96: 1n << 95n,
    maxSqrtPriceX96: 1n << 97n,
  };
  const encodeRebalance = (i: MoveIntent) => ({
    to: i.vault,
    data: encodeFunctionData({ abi: VAULT_MOVE_ABI, functionName: "rebalance", args: [request] }),
  });
  const violation = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "TierShareExceeded", args: [1001n, 1000n] });
  const { c, seen } = client(() =>
    encodeFunctionResult({
      abi: VAULT_MOVE_ABI,
      functionName: "previewRebalance",
      result: [violation, 1001n, 10_000n],
    }),
  );
  const sim = chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove: encodeRebalance });
  const preview = await sim.preview(await sim.prepare(intent));
  assert.deepEqual(preview, { violation, swapValue: "1001", vaultValue: "10000" });
  const call = seen[0] as { from: string; to: string; data: `0x${string}` };
  assert.equal(call.from.toLowerCase(), AGENT);
  assert.equal(call.to.toLowerCase(), VAULT);
  const asked = decodeFunctionData({ abi: VAULT_MOVE_ABI, data: call.data });
  assert.equal(asked.functionName, "previewRebalance");
  assert.deepEqual(asked.args, [request]);
  // Bytes that are not the vault's rebalance are never previewed as if they were.
  const other = chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove });
  await assert.rejects(other.preview(await other.prepare(intent)), /not FamiliarVault\.rebalance/);
  assert.equal(seen.length, 1);
});
