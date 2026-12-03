import assert from "node:assert/strict";
import { test } from "node:test";
import type { CouncilDecision, Hex } from "@familiar/shared";
import {
  HttpRequestError,
  InternalRpcError,
  InvalidInputRpcError,
  RpcRequestError,
  TimeoutError,
  UnknownRpcError,
} from "viem";
import { english, generateMnemonic } from "viem/accounts";
import type { PreparedMove } from "../agents/ports.ts";
import { AGENT_WINDOW, buildMoveRequest, encodeRebalance } from "./encode.ts";
import { Executor, errorText, nodeAnswered, txUrl } from "./executor.ts";
import { AgentWallets } from "./wallets.ts";

// Refusals the executor makes before it touches a chain: it has no RPC here, so anything that got further would fail
// with "no RPC" instead of the reason under test.
const VAULT: Hex = "0x00000000000000000000000000000000000000aa";
const AGENT: Hex = "0x00000000000000000000000000000000000000c0";
const NOW = Date.parse("2026-12-04T12:00:00Z");

const to = { tickLower: 0, tickUpper: 200 };
const swap = { zeroForOne: true, amountIn: "1000", amountUsd: 1 };

function prepared(): PreparedMove {
  const m = buildMoveRequest(
    {
      range: { tickLower: -100, tickUpper: 100 },
      pool: {
        manager: VAULT,
        id: `0x${"11".repeat(32)}`,
        token0: VAULT,
        token1: VAULT,
        fee: 3000,
        tickSpacing: 10,
        hooks: VAULT,
        sqrtPriceX96: 2n ** 96n,
        tick: 0,
      },
    },
    to,
    swap,
    AGENT_WINDOW,
  );
  return {
    intent: { chain: "unichain-sepolia", vault: VAULT, from: AGENT, to, swap },
    to: VAULT,
    data: encodeRebalance(m),
    value: "0",
  };
}

function decision(over: Partial<CouncilDecision> = {}): CouncilDecision {
  return {
    meetingId: "meeting-1",
    chain: "unichain-sepolia",
    vault: VAULT,
    action: "move",
    route: "execute",
    to,
    ...over,
  } as CouncilDecision;
}

const executor = () =>
  new Executor({ wallets: new AgentWallets(generateMnemonic(english)), chains: {}, now: () => NOW, log: () => {} });

test("a move whose reference expired is refused as expired and never reaches a chain", async () => {
  const ex = executor();
  const result = await ex.execute(decision(), prepared(), { notAfter: new Date(NOW - 1).toISOString() });
  assert.equal(result.status, "refused");
  assert.equal(result.status === "refused" && result.reason, "expired");
  assert.equal(await ex.handoffStatus("unichain-sepolia", "meeting-1"), "expired");
  assert.equal(ex.executions()[0]?.status, "refused");
});

test("only a move routed to execute, for the decision's own vault and range, is taken", async () => {
  const ex = executor();
  const cases: [string, CouncilDecision, PreparedMove][] = [
    ["signature route", decision({ meetingId: "a", route: "signature" }), prepared()],
    ["hold", decision({ meetingId: "b", action: "hold", to: null }), prepared()],
    ["other range", decision({ meetingId: "c", to: { tickLower: 10, tickUpper: 210 } }), prepared()],
    ["other bytes", decision({ meetingId: "d" }), { ...prepared(), data: "0x12345678" }],
    ["value attached", decision({ meetingId: "e" }), { ...prepared(), value: "1" }],
  ];
  for (const [label, d, move] of cases) {
    const result = await ex.execute(d, move, { notAfter: null });
    assert.equal(result.status, "refused", label);
    assert.equal(result.status === "refused" && result.reason, "other", label);
  }
});

test("the same meeting is answered once: a second hand-off gets the first answer", async () => {
  const ex = executor();
  const first = ex.execute(decision(), prepared(), { notAfter: null });
  const second = ex.execute(decision(), prepared(), { notAfter: new Date(NOW - 1).toISOString() });
  assert.equal(first, second);
  const result = await first;
  // No RPC for the chain: refused (not expired), and nothing sent.
  assert.equal(result.status === "refused" && result.reason, "other");
  assert.equal(ex.executions().length, 1);
  assert.equal(await ex.handoffStatus("unichain-sepolia", "meeting-1"), "not-found");
  assert.equal(await ex.handoffStatus("unichain-sepolia", "never-seen"), "not-found");
});

test("explorer links follow each chain's explorer", () => {
  const hash: Hex = `0x${"ab".repeat(32)}`;
  assert.equal(txUrl("unichain-sepolia", hash), `https://sepolia.uniscan.xyz/tx/${hash}`);
  assert.equal(txUrl("hedera-testnet", hash), `https://hashscan.io/testnet/transaction/${hash}`);
});

test("a failed send is 'not sent' only when the node answered with an error, never when the answer was lost", () => {
  const url = "https://rpc.example/v1/secret-key";
  const answer = (code: number, message: string) =>
    new RpcRequestError({ body: {}, error: { code, message }, url, status: 200 });
  // What viem's http transport throws for a JSON-RPC error: mapped by code, or the request error itself.
  assert.equal(nodeAnswered(new InvalidInputRpcError(answer(-32000, "nonce too low"))), true);
  assert.equal(nodeAnswered(new InternalRpcError(answer(-32603, "internal error"))), true);
  assert.equal(nodeAnswered(answer(-32099, "rejected")), true);
  // A gateway's 502, a timeout, a dropped connection: the transaction may have arrived.
  assert.equal(nodeAnswered(new HttpRequestError({ url, status: 502, details: "Bad Gateway" })), false);
  assert.equal(nodeAnswered(new TimeoutError({ body: {}, url })), false);
  assert.equal(nodeAnswered(new UnknownRpcError(new TypeError("fetch failed"))), false);
  assert.equal(nodeAnswered(new Error("socket hang up")), false);
});

test("error text keeps one line and no RPC path or query, but keeps explorer links", () => {
  assert.equal(errorText(new Error("first\nURL: https://rpc.example/key")), "first");
  assert.equal(
    errorText(new Error("failed to reach https://user:pw@rpc.example/v2/abc123?key=x (502)")),
    "failed to reach https://rpc.example/… (502)",
  );
  // viem keeps the node's words apart from its generic short message.
  const nonce = new InvalidInputRpcError(
    new RpcRequestError({ body: {}, error: { code: -32000, message: "nonce too low" }, url: "https://rpc.example/k" }),
  );
  assert.equal(errorText(nonce), "Missing or invalid parameters. (nonce too low)");
  const link = txUrl("unichain-sepolia", `0x${"cd".repeat(32)}`);
  assert.equal(errorText(new Error(`the registration ${link} reverted`)), `the registration ${link} reverted`);
});
