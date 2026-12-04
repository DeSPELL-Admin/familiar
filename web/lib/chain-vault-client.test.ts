import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionResult, getAddress, type Hex, parseUnits, zeroAddress } from "viem";
import { createChainVaultClient } from "./chain-vault-client.ts";
import { AGENT_GAS, DEPLOYMENTS, FACTORY_ABI, TOKEN_ABI } from "./onchain.ts";
import { OWNER_SESSION_HEADER } from "./owner-session.ts";
import { POOLS } from "./pools.ts";
import {
  SessionChangedError,
  type SignStep,
  type VaultDraft,
  VaultExistsError,
  WalletRejectedError,
} from "./vault-client.ts";

const owner = "0x7a1c000000000000000000000000000000003e90" as const;
const agent = "0x00000000000000000000000000000000000a6e17" as const;
const vault = "0x000000000000000000000000000000000000f00d" as const;
const d = DEPLOYMENTS["eth-usdc"];
const pool = POOLS.find((p) => p.id === "eth-usdc");
if (!pool) throw new Error("pool");
const draft: VaultDraft = {
  pool,
  range: { lo: 1900, hi: 2100 },
  amounts: [0.25, 500],
  preset: 2,
  slippage: 0.005,
  owner,
};
const e18 = (x: string) => parseUnits(x, 18);

interface Chain {
  balances: Record<string, bigint>;
  allowances: Record<string, bigint>;
  vaultOf: Hex;
  agentBalance: bigint;
  sent: { to: string; data: string; value?: string }[];
  signed: unknown[];
  receipt: "0x1" | "0x0";
  reject: Set<string>;
  account: string;
  chainId: number;
  identity: { status: number; body: unknown };
  posts: { url: string; headers: Record<string, string>; body: string }[];
  /** GET /agents/:owner `chains`; by default Unichain with `agentBalance` and Hedera's RPC down. */
  chains?: unknown[];
}

function fake(over: Partial<Chain> = {}) {
  const c: Chain = {
    balances: { [d.baseToken]: e18("0.1"), [d.quoteToken]: e18("1000") },
    allowances: { [d.baseToken]: 0n, [d.quoteToken]: e18("500") },
    vaultOf: zeroAddress,
    agentBalance: 0n,
    sent: [],
    signed: [],
    receipt: "0x1",
    reject: new Set(),
    account: owner,
    chainId: 1301,
    identity: {
      status: 200,
      body: {
        identities: [{ chain: "unichain-sepolia", address: agent, agentId: "7", txHash: `0x${"ab".repeat(32)}` }],
      },
    },
    posts: [],
    ...over,
  };
  const request = async ({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> => {
    if (method === "eth_call") {
      // On another chain nothing is deployed at these addresses: the call returns no data.
      if (c.chainId !== 1301) return "0x";
      const { to, data } = params[0] as { to: string; data: Hex };
      if (to === d.factory) {
        decodeFunctionData({ abi: FACTORY_ABI, data });
        return encodeFunctionResult({ abi: FACTORY_ABI, functionName: "vaultOf", result: c.vaultOf });
      }
      const call = decodeFunctionData({ abi: TOKEN_ABI, data });
      const value = call.functionName === "balanceOf" ? (c.balances[to] ?? 0n) : (c.allowances[to] ?? 0n);
      return encodeFunctionResult({ abi: TOKEN_ABI, functionName: call.functionName as "balanceOf", result: value });
    }
    if (method === "eth_sendTransaction") {
      const tx = params[0] as { to: string; data: string; value?: string };
      if (c.reject.has(tx.to)) throw Object.assign(new Error("User rejected"), { code: 4001 });
      c.sent.push(tx);
      return `0x${String(c.sent.length).padStart(64, "0")}`;
    }
    if (method === "eth_getTransactionReceipt") return { status: c.receipt };
    if (method === "eth_signTypedData_v4") {
      if (c.reject.has("sign")) throw Object.assign(new Error("User rejected"), { code: 4001 });
      c.signed.push(params);
      return `0x${"11".repeat(65)}`;
    }
    throw new Error(`unexpected ${method}`);
  };
  const fetchFake = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      c.posts.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return Response.json(c.identity.body, { status: c.identity.status });
    }
    return Response.json({
      owner,
      agent,
      chains: c.chains ?? [
        { chain: "unichain-sepolia", balance: c.agentBalance.toString(), registered: false, agentId: null },
        { chain: "hedera-testnet", error: "rpc down" },
      ],
    });
  }) as typeof fetch;
  const client = createChainVaultClient({
    request,
    session: async () => ({ account: c.account, chainId: c.chainId }),
    fetch: fetchFake,
    pollMs: 1,
  });
  return { c, client };
}

const kinds = (steps: SignStep[]) => steps.map((s) => [s.kind, s.token ?? null]);

test("plan: mints what the wallet lacks, skips an approval already given, sends the agent gas, then createVault", async () => {
  const { client } = fake();
  const steps = await client.plan?.(draft);
  assert.ok(steps);
  assert.deepEqual(kinds(steps), [
    ["mint", 0],
    ["approve", 0],
    ["gas", null],
    ["deposit", null],
  ]);
  const [mint, approve, gas, deposit] = steps;
  assert.equal(mint?.call?.to, d.baseToken);
  const minted = decodeFunctionData({ abi: TOKEN_ABI, data: mint?.call?.data ?? "0x" });
  assert.deepEqual(minted.args, [getAddress(owner), e18("0.15")], "only the 0.15 tETH short");
  assert.equal(approve?.call?.to, d.baseToken, "tUSD already has a 500 allowance");
  assert.equal(gas?.call?.to, agent);
  assert.equal(gas?.call?.value, AGENT_GAS["unichain-sepolia"].send);
  const created = decodeFunctionData({ abi: FACTORY_ABI, data: deposit?.call?.data ?? "0x" });
  assert.equal(created.functionName, "createVault");
  assert.equal((created.args as readonly unknown[])[3], getAddress(agent));
  assert.equal((created.args as readonly unknown[])[4], 2);
});

test("plan: nothing extra when the wallet and the agent already have enough", async () => {
  const { client } = fake({
    balances: { [d.baseToken]: e18("1"), [d.quoteToken]: e18("1000") },
    allowances: { [d.baseToken]: e18("1"), [d.quoteToken]: e18("1000") },
    agentBalance: e18("1"),
  });
  assert.deepEqual(kinds((await client.plan?.(draft)) ?? []), [["deposit", null]]);
});

test("plan: an existing vault on the pool stops before anything is signed", async () => {
  const { client, c } = fake({ vaultOf: vault });
  await assert.rejects(client.plan?.(draft) ?? Promise.resolve(), VaultExistsError);
  assert.equal(c.sent.length, 0);
});

test("plan: without the agent's balance on the vault's chain it stops before anything is signed", async () => {
  for (const [chains, why] of [
    [[{ chain: "hedera-testnet", balance: "0", registered: false, agentId: null }], /does not run Unichain Sepolia/],
    [[{ chain: "unichain-sepolia", error: "rpc down" }], /could not be read \(rpc down\)/],
  ] as const) {
    const { client, c } = fake({ chains: [...chains] });
    await assert.rejects(client.plan?.(draft) ?? Promise.resolve(), why);
    assert.equal(c.sent.length, 0);
  }
});

test("plan: reads only as the owner on the vault's chain", async () => {
  const { client, c } = fake({ chainId: 296 });
  await assert.rejects(
    client.plan?.(draft) ?? Promise.resolve(),
    (e) => e instanceof SessionChangedError && e.what === "chain",
  );
  c.chainId = 1301;
  c.account = "0xbbbb000000000000000000000000000000000002";
  await assert.rejects(
    client.plan?.(draft) ?? Promise.resolve(),
    (e) => e instanceof SessionChangedError && e.what === "account",
  );
});

test("finish: MetaMask on another network after the deposit is a chain change, not a failed read", async () => {
  const { client, c } = fake({ vaultOf: vault, chainId: 296 });
  await assert.rejects(
    client.finish(draft, [{ txHash: `0x${"cd".repeat(32)}` }]),
    (e) => e instanceof SessionChangedError && e.what === "chain",
  );
  assert.equal(c.signed.length, 0);
  assert.equal(c.posts.length, 0);
});

test("runStep: sends from the owner and waits for the receipt; rejection, a failed receipt and a changed account", async () => {
  const { client, c } = fake();
  const steps = (await client.plan?.(draft)) ?? [];
  const gas = steps.find((s) => s.kind === "gas");
  assert.ok(gas);
  const r = await client.runStep(draft, gas);
  assert.match(r.txHash, /^0x0+1$/);
  assert.deepEqual(c.sent[0], {
    from: owner,
    to: agent,
    data: "0x",
    value: `0x${AGENT_GAS["unichain-sepolia"].send.toString(16)}`,
  });

  c.reject.add(agent);
  await assert.rejects(client.runStep(draft, gas), WalletRejectedError);
  c.reject.clear();
  c.receipt = "0x0";
  await assert.rejects(client.runStep(draft, gas), /failed on chain: https:\/\/sepolia\.uniscan\.xyz\/tx\//);
  c.receipt = "0x1";
  c.account = "0xbbbb000000000000000000000000000000000002";
  await assert.rejects(client.runStep(draft, gas), SessionChangedError);
  c.account = owner;
  c.chainId = 296;
  await assert.rejects(client.runStep(draft, gas), SessionChangedError);
});

test("finish: one owner-session signature, sent as the header with the registration", async () => {
  const { client, c } = fake({ vaultOf: vault });
  const out = await client.finish(draft, [{ txHash: `0x${"cd".repeat(32)}` }]);
  assert.equal(out.vault, getAddress(vault));
  assert.equal(out.depositTx, `0x${"cd".repeat(32)}`);
  assert.deepEqual(out.agent, {
    address: agent,
    agentId: 7,
    registrations: [{ chain: "unichain-sepolia", txHash: `0x${"ab".repeat(32)}` }],
  });
  assert.equal(c.signed.length, 1);
  const [signer, json] = c.signed[0] as [string, string];
  assert.equal(signer, owner);
  const typed = JSON.parse(json);
  assert.equal(typed.primaryType, "OwnerSession");
  assert.deepEqual(typed.domain, {
    name: "Familiar",
    version: "1",
    chainId: 1301,
    verifyingContract: getAddress(vault),
  });
  assert.equal(typed.message.expiresAt - typed.message.issuedAt, 86_400);

  const post = c.posts[0];
  assert.ok(post);
  assert.equal(post.url, `/api/agents/${owner}/identity`);
  assert.deepEqual(JSON.parse(post.body), { chain: "unichain-sepolia" });
  const header = post.headers[OWNER_SESSION_HEADER] ?? "";
  const session = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  assert.deepEqual(session, { ...typed.message, signature: `0x${"11".repeat(65)}` });
});

test("finish: a refused registration still opens the vault and says why; a refused signature asks again", async () => {
  const { client, c } = fake({
    vaultOf: vault,
    identity: {
      status: 409,
      body: { identities: [], errors: [{ chain: "unichain-sepolia", error: "insufficient funds for gas" }] },
    },
  });
  const out = await client.finish(draft, [{ txHash: `0x${"cd".repeat(32)}` }]);
  assert.equal(out.agent.agentId, null);
  assert.equal(out.agent.registrationError, "insufficient funds for gas");
  assert.equal(out.agent.address, agent);

  c.reject.add("sign");
  await assert.rejects(client.finish(draft, [{ txHash: `0x${"cd".repeat(32)}` }]), WalletRejectedError);
});
