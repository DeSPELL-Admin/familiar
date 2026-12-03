import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom } from "viem";
import { hookRevert } from "./fake.ts";
import type { MoveIntent } from "./ports.ts";
import { decodeRevert } from "./revert.ts";
import { chainSimulator } from "./simulate.ts";

const VAULT = "0x000000000000000000000000000000000000fa01";
const AGENT = "0x00000000000000000000000000000000000000b2";
const intent: MoveIntent = {
  chain: "unichain-sepolia",
  vault: VAULT,
  from: AGENT,
  to: { tickLower: -197_280, tickUpper: -196_320 },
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

test("the exact move is sent with eth_call from the agent wallet; success passes", async () => {
  const { c, seen } = client(() => "0x");
  const result = await chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove }).simulate(intent);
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
  const result = await chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove }).simulate(intent);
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
  await assert.rejects(chainSimulator({ clients: { "unichain-sepolia": c }, encodeMove }).simulate(intent));
  await assert.rejects(
    chainSimulator({ clients: {}, encodeMove }).simulate(intent),
    /no RPC client for unichain-sepolia/,
  );
});
