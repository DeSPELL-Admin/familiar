import assert from "node:assert/strict";
import { test } from "node:test";
import type { CouncilDecision, Hex } from "@familiar/shared";
import {
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  HttpRequestError,
  InternalRpcError,
  InvalidInputRpcError,
  RpcRequestError,
  TimeoutError,
  toHex,
  UnknownRpcError,
} from "viem";
import { english, generateMnemonic } from "viem/accounts";
import { unichainSepolia } from "viem/chains";
import type { PreparedMove } from "../agents/ports.ts";
import { AGENT_WINDOW, buildMoveRequest, encodeRebalance } from "./encode.ts";
import { Executor, errorText, nodeAnswered, txUrl } from "./executor.ts";
import { IDENTITY_ABI, REGISTERED_EVENT } from "./identity.ts";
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

// ------------------------------------------------------------------------------------- the agent id, found again

const REGISTRY: Hex = "0x00000000000000000000000000000000000000e1";
const HEAD = 70_000_000n;

/**
 * A chain's RPC as both testnets' public RPCs answer: log queries over at most 1,000 blocks, `balanceOf` at past
 * blocks (no code before the registry's deployment), and the wallet's registration at block `registeredAt`.
 */
function registryRpc(agent: Hex, options: { registeredAt: bigint; logs?: boolean; pastReads?: boolean }) {
  const seen = { logQueries: 0, pastReads: 0 };
  // Deployed shortly before the registration (as ours on Unichain Sepolia): the search reads blocks before it too.
  const deployedAt = HEAD - 63_000n;
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        const [first, block] = (params ?? []) as [Record<string, string>, string | undefined];
        if (method === "eth_chainId") return toHex(unichainSepolia.id);
        if (method === "eth_blockNumber") return toHex(HEAD);
        if (method === "eth_getBalance") return "0x0";
        if (method === "eth_call") {
          const { args } = decodeFunctionData({ abi: IDENTITY_ABI, data: first.data as Hex });
          assert.equal(String(args?.[0]).toLowerCase(), agent.toLowerCase());
          const at = block?.startsWith("0x") ? BigInt(block) : HEAD;
          if (at !== HEAD) {
            seen.pastReads++;
            if (options.pastReads === false) throw new Error("missing trie node");
          }
          if (at < deployedAt) return "0x";
          return encodeAbiParameters([{ type: "uint256" }], [at >= options.registeredAt ? 1n : 0n]);
        }
        if (method === "eth_getLogs") {
          seen.logQueries++;
          const from = BigInt(first.fromBlock ?? "0x0");
          const to = first.toBlock?.startsWith("0x") ? BigInt(first.toBlock) : HEAD;
          if (to - from + 1n > 1_000n) throw new Error("exceeded max block range of 1000");
          if (options.logs === false || options.registeredAt < from || options.registeredAt > to) return [];
          return [
            {
              address: REGISTRY,
              topics: encodeEventTopics({
                abi: [REGISTERED_EVENT],
                eventName: "Registered",
                args: { agentId: 227n, owner: agent },
              }),
              data: encodeAbiParameters([{ type: "string" }], ["data:application/json;base64,e30="]),
              blockNumber: toHex(options.registeredAt),
              blockHash: `0x${"ab".repeat(32)}`,
              transactionHash: `0x${"cd".repeat(32)}`,
              transactionIndex: "0x0",
              logIndex: "0x0",
              removed: false,
            },
          ];
        }
        throw new Error(`unexpected ${method}`);
      },
    },
    { retryCount: 0 },
  );
  return { seen, transport };
}

function lookupExecutor(registeredBlocksAgo: bigint, options: { logs?: boolean; pastReads?: boolean } = {}) {
  const wallets = new AgentWallets(generateMnemonic(english));
  const agent = wallets.of(VAULT).address;
  const rpc = registryRpc(agent, { registeredAt: HEAD - registeredBlocksAgo, ...options });
  const executor = new Executor({
    wallets,
    chains: {
      "unichain-sepolia": {
        chain: unichainSepolia,
        transport: rpc.transport,
        factory: VAULT,
        identityRegistry: REGISTRY,
      },
    },
    now: () => NOW,
    log: () => {},
  });
  const agentId = async () => {
    const [here] = (await executor.agentStatus(VAULT)).chains;
    assert.ok(here && "agentId" in here, JSON.stringify(here));
    assert.equal(here.registered, true);
    return here.agentId;
  };
  return { executor, seen: rpc.seen, agentId };
}

test("an identity registered days ago elsewhere is found by reading past blocks and one 1,000-block log window", async () => {
  // About 17 hours on Unichain, 35 on Hedera: past the newest 50 windows the search used to stop at.
  const { executor, seen, agentId } = lookupExecutor(62_500n);
  // The vault page asks twice at once: one lookup.
  assert.deepEqual(await Promise.all([agentId(), agentId()]), ["227", "227"]);
  assert.equal(seen.logQueries, 2, "the whole history (refused), then the one window holding the registration");
  assert.ok(seen.pastReads <= 14, `${seen.pastReads} past reads`);
  // Found once, kept: no more reads for the page or the scorer.
  const reads = { ...seen };
  assert.equal(await agentId(), "227");
  assert.equal(await executor.identityOf("unichain-sepolia", VAULT), "227");
  assert.deepEqual(seen, reads);
});

test("without past reads the newest windows are searched; a wallet whose id no log shows is not searched again at once", async () => {
  const pruned = lookupExecutor(2_500n, { pastReads: false });
  assert.equal(await pruned.agentId(), "227");
  assert.equal(pruned.seen.logQueries, 4, "the whole history, then three windows back");

  const unseen = lookupExecutor(2_500n, { logs: false });
  assert.equal(await unseen.agentId(), null);
  const queries = unseen.seen.logQueries;
  assert.equal(await unseen.agentId(), null);
  assert.equal(unseen.seen.logQueries, queries, "the page's next poll does not search again");
  await assert.rejects(unseen.executor.identityOf("unichain-sepolia", VAULT), /logs do not show/);
});
