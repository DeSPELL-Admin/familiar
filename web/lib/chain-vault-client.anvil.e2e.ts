/**
 * The web's vault client against the real contracts on a local anvil chain (DES-827): DeployV4, DeployFamiliar and
 * CreatePool from contracts/script, then a new user with no test tokens opens a vault through the client the screen
 * uses, the way MetaMask would sign it (a local account stands in for the wallet). Nothing leaves this machine.
 *
 *   pnpm --filter @familiar/web test:anvil      (needs anvil and forge on PATH)
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  type Hex,
  http,
  parseAbi,
  parseEther,
  recoverTypedDataAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createChainVaultClient } from "./chain-vault-client.ts";
import { splitValue } from "./deposit.ts";
import { AGENT_GAS, baseIsToken0, FACTORY_ABI, type PoolDeployment, rangeTicks } from "./onchain.ts";
import {
  BPS,
  depositSteps,
  isClosed,
  pairedAmounts,
  previewWithdraw,
  type ReadCall,
  rangeSplit,
  readHoldings,
  readPoolRange,
  revokeAgentCall,
  withdrawCall,
} from "./owner-liquidity.ts";
import { OWNER_SESSION_HEADER } from "./owner-session.ts";
import { POOLS } from "./pools.ts";
import { rangeAround } from "./range.ts";
import { type VaultDraft, VaultExistsError } from "./vault-client.ts";

const run = promisify(execFile);
const CONTRACTS = fileURLToPath(new URL("../../contracts/", import.meta.url));
const SCRIPTS = ["DeployV4", "DeployFamiliar", "CreatePool"];
const PORT = await new Promise<number>((resolve, reject) => {
  const probe = createNetServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});
/** This run's own chain id, so the deploy record and the RPC are this run's and never a real chain's. */
const CHAIN_ID = 3_133_700_000 + PORT;
const RECORD = `${CONTRACTS}deployments/${CHAIN_ID}.json`;
const RPC = `http://127.0.0.1:${PORT}`;
const INIT_TICK = 78240; // ~2,500 tUSD per tETH
const anvilChain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const deployerKey = generatePrivateKey();
const deployer = privateKeyToAccount(deployerKey);
/** The user: a fresh account with gas money and no test tokens. */
const user = privateKeyToAccount(generatePrivateKey());
const agent = privateKeyToAccount(generatePrivateKey()).address;

let anvil: ChildProcess;
const client = createPublicClient({ chain: anvilChain, transport: http(RPC), pollingInterval: 50 });
const wallet = createWalletClient({ account: user, chain: anvilChain, transport: http(RPC) });
let deployment: PoolDeployment;
/** The vault the first test opens; the owner's liquidity test goes on with it. */
let opened: Hex | null = null;

async function forge(script: string, env: Record<string, string> = {}): Promise<void> {
  try {
    await run(
      "forge",
      ["script", `script/${script}.s.sol`, "--rpc-url", RPC, "--broadcast", "--slow", "--sender", deployer.address],
      // The deployer key goes to forge through its environment (vm.envUint), never on the command line.
      {
        cwd: CONTRACTS,
        env: { ...process.env, ...env, DEPLOYER_PRIVATE_KEY: deployerKey },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (error) {
    const out = `${(error as { stdout?: string }).stdout ?? ""}\n${(error as { stderr?: string }).stderr ?? ""}`;
    throw new Error(`forge ${script} failed:\n${out.split("\n").slice(-25).join("\n")}`);
  }
}

const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never) as Promise<unknown>;

before(async () => {
  anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", String(CHAIN_ID), "--silent"], { stdio: "ignore" });
  let id: number | null = null;
  for (let i = 0; id === null; i++) {
    id = await client.getChainId().catch((error: unknown) => {
      if (i > 100) throw error;
      return null;
    });
    if (id === null) await new Promise((r) => setTimeout(r, 100));
  }
  if (id !== CHAIN_ID) throw new Error(`port ${PORT} answers with chain ${id}, not this run's anvil`);
  for (const a of [deployer.address, user.address]) {
    await rpc("anvil_setBalance", [a, `0x${parseEther("1000").toString(16)}`]);
  }
  rmSync(RECORD, { force: true });
  await forge("DeployV4");
  await forge("DeployFamiliar");
  await forge("CreatePool", { INIT_TICK: String(INIT_TICK) });
  const r = JSON.parse(readFileSync(RECORD, "utf8")) as Record<string, string | number>;
  deployment = {
    chain: "unichain-sepolia",
    chainId: CHAIN_ID,
    factory: r.factory as Hex,
    hook: r.hook as Hex,
    poolId: r.poolId as Hex,
    baseToken: r.baseToken as Hex,
    quoteToken: r.quoteToken as Hex,
    baseSymbol: "tETH",
    quoteSymbol: "tUSD",
    baseDecimals: 18,
    quoteDecimals: 18,
    fee: Number(r.fee),
    tickSpacing: Number(r.tickSpacing),
  };
});

after(() => {
  anvil?.kill();
  rmSync(RECORD, { force: true });
  for (const script of SCRIPTS) {
    for (const dir of ["broadcast", "cache"]) {
      rmSync(`${CONTRACTS}${dir}/${script}.s.sol/${CHAIN_ID}`, { recursive: true, force: true });
    }
  }
});

/** MetaMask as the page sees it: the user's account signs and sends; reads go to the chain's RPC. */
async function provider({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> {
  if (method === "eth_sendTransaction") {
    const tx = params[0] as { from: Hex; to: Hex; data: Hex; value?: Hex };
    assert.equal(tx.from.toLowerCase(), user.address.toLowerCase());
    return wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      ...(tx.value ? { value: BigInt(tx.value) } : {}),
    } as never);
  }
  if (method === "eth_signTypedData_v4") {
    const [from, json] = params as [Hex, string];
    assert.equal(from.toLowerCase(), user.address.toLowerCase());
    const { domain, types, primaryType, message } = JSON.parse(json);
    const { EIP712Domain: _, ...rest } = types;
    return user.signTypedData({ domain, types: rest, primaryType, message } as never);
  }
  return rpc(method, params);
}

const VAULT_ABI = parseAbi([
  "function owner() view returns (address)",
  "function agent() view returns (address)",
  "function tier() view returns (uint8)",
  "function tierCeiling() view returns (uint8)",
  "function tickLower() view returns (int24)",
  "function tickUpper() view returns (int24)",
  "function liquidity() view returns (uint128)",
  "function totalValue() view returns (uint256 amount0, uint256 amount1, uint256 valueInToken1)",
]);

test("a new user opens a vault: mint, approve, agent gas, createVault, then one owner session for the registration", async () => {
  const pool = POOLS.find((p) => p.id === "eth-usdc");
  assert.ok(pool);
  const price = 1.0001 ** INIT_TICK;
  const range = rangeAround(price, 0.05, 0);
  const draft: VaultDraft = {
    pool: { ...pool, price },
    range,
    amounts: splitValue(1000, price, range),
    preset: 2,
    slippage: 0.005,
    owner: user.address,
  };
  const posts: { headers: Record<string, string>; body: string }[] = [];
  const fetchFake = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ headers: init.headers as Record<string, string>, body: String(init.body) });
      return Response.json({
        identities: [{ chain: "unichain-sepolia", address: agent, agentId: "3", txHash: `0x${"ab".repeat(32)}` }],
        errors: [],
      });
    }
    assert.equal(url, `/api/agents/${user.address}`);
    const balance = await client.getBalance({ address: agent });
    return Response.json({
      owner: user.address,
      agent,
      chains: [{ chain: "unichain-sepolia", balance: balance.toString(), registered: false, agentId: null }],
    });
  }) as typeof fetch;
  const vaults = createChainVaultClient({
    request: provider,
    // The screen checks MetaMask is on Unichain Sepolia (1301); this chain has its own id.
    session: async () => ({ account: user.address, chainId: 1301 }),
    fetch: fetchFake,
    pollMs: 50,
    deployments: { "eth-usdc": deployment, "hbar-usdc": deployment },
  });

  const steps = (await vaults.plan?.(draft)) ?? [];
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["mint", "mint", "approve", "approve", "gas", "deposit"],
  );
  const results = [];
  for (const step of steps) results.push(await vaults.runStep(draft, step));
  const created = await vaults.finish(draft, results);

  const vault = await client.readContract({
    address: deployment.factory,
    abi: FACTORY_ABI,
    functionName: "vaultOf",
    args: [user.address, deployment.poolId],
  });
  assert.equal(created.vault, vault);
  opened = vault;
  const read = (functionName: (typeof VAULT_ABI)[number]["name"]) =>
    client.readContract({ address: vault, abi: VAULT_ABI, functionName } as never) as Promise<unknown>;
  assert.equal(String(await read("owner")).toLowerCase(), user.address.toLowerCase());
  assert.equal(String(await read("agent")).toLowerCase(), agent.toLowerCase());
  assert.equal(await read("tier"), 0);
  assert.equal(await read("tierCeiling"), 2);
  const ticks = rangeTicks(deployment, range);
  assert.equal(await read("tickLower"), ticks.tickLower);
  assert.equal(await read("tickUpper"), ticks.tickUpper);
  assert.ok(((await read("liquidity")) as bigint) > 0n, "the deposit went into the range");
  const [, , value] = (await read("totalValue")) as [bigint, bigint, bigint];
  // valueInToken1 is in currency1: tUSD when tETH sorts first, else tETH (this run's addresses decide).
  const usd = (Number(value) / 1e18) * (baseIsToken0(deployment) ? 1 : price);
  assert.ok(usd > 990 && usd <= 1000.01, `vault value ${usd}`);
  assert.equal(await client.getBalance({ address: agent }), AGENT_GAS["unichain-sepolia"].send);
  console.log(
    `  base is token${baseIsToken0(deployment) ? 0 : 1} · vault ${vault} · ticks ${ticks.tickLower}..${ticks.tickUpper} · value ${usd.toFixed(2)} tUSD`,
  );

  // The registration went out with the owner's session: signed by the user, for this vault.
  assert.equal(posts.length, 1);
  const header = posts[0]?.headers[OWNER_SESSION_HEADER] ?? "";
  const session = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  assert.equal(session.vault, vault);
  const signer = await recoverTypedDataAddress({
    domain: { name: "Familiar", version: "1", chainId: 1301, verifyingContract: vault },
    types: {
      OwnerSession: [
        { name: "owner", type: "address" },
        { name: "chain", type: "string" },
        { name: "vault", type: "address" },
        { name: "issuedAt", type: "uint256" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "OwnerSession",
    message: { ...session, issuedAt: BigInt(session.issuedAt), expiresAt: BigInt(session.expiresAt) },
    signature: session.signature,
  });
  assert.equal(signer, user.address);
  assert.equal(created.agent.agentId, 3);

  // One vault per owner and pool: a second try stops before anything is signed.
  await assert.rejects(vaults.plan?.(draft) ?? Promise.resolve(), VaultExistsError);
});

/** The page's reads (DES-890) go to the chain's RPC; here, this anvil. */
const anvilRead: ReadCall = async (call) => (await rpc("eth_call", [call, "latest"])) as Hex;

/** The owner's MetaMask stand-in: send one call and wait for it, as the card does for each step. */
async function ownerSends(call: { to: Hex; data: Hex }): Promise<void> {
  const hash = await wallet.sendTransaction({ to: call.to, data: call.data } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
}

const tokenAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const balances = async () =>
  Promise.all(
    [deployment.baseToken, deployment.quoteToken].map((address) =>
      client.readContract({ address, abi: tokenAbi, functionName: "balanceOf", args: [user.address] }),
    ),
  );

test("the owner adds liquidity, removes 25% as previewed, empties and refills it, then closes the vault and revokes the agent", async () => {
  assert.ok(opened, "the first test opened a vault");
  const vault = opened;
  const before = await readHoldings(deployment, vault, anvilRead);
  assert.ok(before.amounts[0] > 0 && before.amounts[1] > 0, "the vault is in range: both tokens");
  assert.equal(before.agent.toLowerCase(), agent.toLowerCase());
  assert.ok(Math.abs((before.price ?? 0) / 1.0001 ** INIT_TICK - 1) < 0.01, `price ${before.price}`);

  // Add: 0.01 tETH and the tUSD the vault's split asks for. The first test minted only what the vault took, so the
  // user gets test tokens first.
  const add = pairedAmounts(0, 0.01, before.amounts);
  assert.ok(add);
  const mint = parseAbi(["function mint(address to, uint256 value)"]);
  for (const t of [deployment.baseToken, deployment.quoteToken]) {
    await ownerSends({
      to: t,
      data: encodeFunctionData({ abi: mint, functionName: "mint", args: [user.address, parseEther("100000")] }),
    });
  }
  const steps = await depositSteps(deployment, vault, user.address, add, anvilRead);
  assert.deepEqual(
    steps.map((x) => x.label),
    ["Approve tETH", "Approve tUSD", "Add liquidity"],
  );
  for (const step of steps) await ownerSends(step.call);
  const added = await readHoldings(deployment, vault, anvilRead);
  const grew = (added.amounts[0] - before.amounts[0]) / add[0];
  assert.ok(grew > 0.99 && grew < 1.01, `the vault grew by the deposit (${grew})`);
  // A second add with the same amounts needs no new approvals beyond what is left: the exact amounts were approved.
  const again = await depositSteps(deployment, vault, user.address, add, anvilRead);
  assert.equal(again.at(-1)?.label, "Add liquidity");

  // Remove 25%: what reaches the wallet is what the preview said.
  const preview = await previewWithdraw(deployment, vault, user.address, 2500, added.amounts, anvilRead);
  assert.ok(preview.fees, "anvil simulates the owner's withdraw");
  const b0 = await balances();
  await ownerSends(withdrawCall(vault, 2500));
  const b1 = await balances();
  const got = [Number(formatEther((b1[0] ?? 0n) - (b0[0] ?? 0n))), Number(formatEther((b1[1] ?? 0n) - (b0[1] ?? 0n)))];
  assert.ok(Math.abs((got[0] ?? 0) - preview.amounts[0]) < 1e-12, `base ${got[0]} vs ${preview.amounts[0]}`);
  assert.ok(Math.abs((got[1] ?? 0) - preview.amounts[1]) < 1e-9, `quote ${got[1]} vs ${preview.amounts[1]}`);
  const left = await readHoldings(deployment, vault, anvilRead);
  const kept = left.amounts[0] / added.amounts[0];
  assert.ok(kept > 0.749 && kept < 0.751, `75% stays (${kept})`);

  // All out, then back in: an empty vault takes the split from its range at the pool price.
  await ownerSends(withdrawCall(vault, BPS));
  const emptied = await readHoldings(deployment, vault, anvilRead);
  assert.deepEqual(emptied.amounts, [0, 0]);
  const pool = await readPoolRange(deployment, vault, anvilRead);
  assert.ok(Math.abs(pool.price / (before.price ?? 0) - 1) < 0.01, `pool price ${pool.price} vs ${before.price}`);
  const back = pairedAmounts(0, 0.01, rangeSplit(pool));
  assert.ok(back && back[1] > 0, "in range: both tokens");
  for (const step of await depositSteps(deployment, vault, user.address, back, anvilRead)) await ownerSends(step.call);
  const refilled = await readHoldings(deployment, vault, anvilRead);
  const used = [refilled.amounts[0] / back[0], refilled.amounts[1] / back[1]];
  assert.ok(
    used.every((r) => r > 0.98 && r <= 1.0000001),
    `the range took both tokens as split (${used.join(", ")})`,
  );

  // Close: everything out, then the agent revoked. The agent can no longer move it.
  await ownerSends(withdrawCall(vault, BPS));
  await ownerSends(revokeAgentCall(vault));
  const closed = await readHoldings(deployment, vault, anvilRead);
  assert.equal(isClosed(closed), true);
  console.log(
    `  added ${add[0]} tETH + ${add[1].toFixed(2)} tUSD · 25% out ${preview.amounts.map((x) => x.toFixed(6)).join(" / ")} · closed`,
  );
});
