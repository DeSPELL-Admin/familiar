/**
 * ERC-8004 identity and reputation against the reference v2.0.0 registries on a local anvil chain (DES-831): the
 * registries deployed by contracts/script/DeployERC8004.s.sol as on Unichain Sepolia (the official implementations
 * from their creation code, behind our proxies), an owner's agent wallet registering its identity through the executor,
 * and the scorer writing a score with the ReputationWriter.
 *
 *   pnpm --filter @familiar/server test:anvil      (needs anvil and forge on PATH)
 *
 * Keys and the mnemonic are generated for this run; the deployer key reaches forge through its environment only. The
 * run has its own port and chain id (3133700000 + port); its deploy record and broadcast files are removed afterwards.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Hex } from "@familiar/shared";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  http,
  type PublicClient,
  parseEther,
  parseEventLogs,
} from "viem";
import { english, generateMnemonic, generatePrivateKey, type LocalAccount, privateKeyToAccount } from "viem/accounts";
import { agentRegistrationUri } from "../executor/identity.ts";
import { AgentWallets } from "../executor/wallets.ts";
import { IDENTITY_ABI, REGISTERED_EVENT, REPUTATION_ABI, type Registries } from "./registries.ts";
import { ReputationWriter, type ScoreFeedback } from "./reputation.ts";

const run = promisify(execFile);
const CONTRACTS = fileURLToPath(new URL("../../../contracts/", import.meta.url));
const SAFE_FACTORY = "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7";
const SAFE_FACTORY_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const PORT = await new Promise<number>((resolve, reject) => {
  const probe = createNetServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});
const CHAIN_ID = 3_133_700_000 + PORT;
const RECORD = `${CONTRACTS}deployments/${CHAIN_ID}-erc8004.json`;
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN = "unichain-sepolia" as const; // the writer's label for this chain; the chain id is this run's own
const anvilChain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const deployerKey = generatePrivateKey();
const deployer = privateKeyToAccount(deployerKey);
const scorer = privateKeyToAccount(generatePrivateKey());
const owner = privateKeyToAccount(generatePrivateKey()).address;
const wallets = new AgentWallets(generateMnemonic(english));
const agent = wallets.of(owner);

/**
 * anvil's on-disk past states, in a folder of this run's own that `after` removes. Left to anvil they go under
 * ~/.foundry/anvil/tmp, where a killed anvil leaves them (about 1 GB a run).
 */
const ANVIL_CACHE = mkdtempSync(`${tmpdir()}/familiar-anvil-`);
let anvil: ChildProcess;
let client: PublicClient;
let registries: Registries;
let agentId: string;

const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never) as Promise<unknown>;
const fund = (address: Hex) => rpc("anvil_setBalance", [address, `0x${parseEther("10").toString(16)}`]);
const writerFor = (account: LocalAccount = scorer) =>
  new ReputationWriter({
    scorer: account,
    chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC), registries } },
    log: () => {},
  });

before(async () => {
  anvil = spawn(
    "anvil",
    ["--port", String(PORT), "--chain-id", String(CHAIN_ID), "--silent", "--cache-path", ANVIL_CACHE],
    {
      stdio: "ignore",
    },
  );
  client = createPublicClient({ chain: anvilChain, transport: http(RPC), pollingInterval: 50 }) as PublicClient;
  let id: number | null = null;
  for (let i = 0; id === null; i++) {
    id = await client.getChainId().catch((error: unknown) => {
      if (i > 100) throw error;
      return null;
    });
    if (id === null) await new Promise((r) => setTimeout(r, 100));
  }
  if (id !== CHAIN_ID) throw new Error(`port ${PORT} answers with chain ${id}, not this run's anvil`);
  // Unichain Sepolia has the SAFE singleton factory; a bare anvil does not.
  await rpc("anvil_setCode", [SAFE_FACTORY, SAFE_FACTORY_CODE]);
  for (const address of [deployer.address, scorer.address, agent.address]) await fund(address);
  rmSync(RECORD, { force: true });
  try {
    await run("forge", ["script", "script/DeployERC8004.s.sol", "--rpc-url", RPC, "--broadcast", "--slow"], {
      cwd: CONTRACTS,
      env: { ...process.env, DEPLOYER_PRIVATE_KEY: deployerKey },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const out = `${(error as { stdout?: string }).stdout ?? ""}\n${(error as { stderr?: string }).stderr ?? ""}`;
    throw new Error(`forge DeployERC8004 failed:\n${out.split("\n").slice(-25).join("\n")}`);
  }
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as Registries & { official: boolean };
  assert.equal(record.official, false, "a fresh chain gets our own registries");
  registries = { identity: record.identity, reputation: record.reputation };
});

after(async () => {
  // Wait for anvil to exit before removing its states, so it writes nothing after.
  if (anvil && anvil.exitCode === null && anvil.signalCode === null) {
    const exited = new Promise((resolve) => anvil.once("exit", resolve));
    anvil.kill();
    await exited;
  }
  rmSync(ANVIL_CACHE, { recursive: true, force: true });
  rmSync(RECORD, { force: true });
  for (const dir of ["broadcast", "cache"]) {
    rmSync(`${CONTRACTS}${dir}/DeployERC8004.s.sol/${CHAIN_ID}`, { recursive: true, force: true });
  }
});

test("the agent wallet registers its identity and owns it", async () => {
  const wallet = createWalletClient({ account: wallets.signer(owner), chain: anvilChain, transport: http(RPC) });
  const hash = await wallet.sendTransaction({
    to: registries.identity,
    data: encodeFunctionData({
      abi: IDENTITY_ABI,
      functionName: "register",
      args: [agentRegistrationUri(agent.address)],
    }),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [registered] = parseEventLogs({ abi: [REGISTERED_EVENT], logs: receipt.logs, eventName: "Registered" });
  assert.ok(registered);
  agentId = registered.args.agentId.toString();
  assert.equal(agentId, "0", "the first identity on a fresh registry is 0");
  const ownerOf = await client.readContract({
    address: registries.identity,
    abi: IDENTITY_ABI,
    functionName: "ownerOf",
    args: [BigInt(agentId)],
  });
  assert.equal(ownerOf, agent.address);
});

test("the scorer writes a score; asking again gives the same entry back without a second transaction", async () => {
  const score: ScoreFeedback = {
    chain: CHAIN,
    agentId,
    agent: "lumen",
    vault: "0x000000000000000000000000000000000000fa01",
    value: "8700",
    decimals: 2,
    record: { topicId: "0.0.11718992", sequenceNumber: 33 },
    snapshotHash: "0x8ed7b83615a035712a9de247fab6c88508bf59b2f8dac9c4aaf15e7fdcdd19e4",
  };
  const writer = writerFor();
  const receipt = await writer.give(score);
  assert.equal(receipt.feedbackIndex, "1");
  assert.equal(receipt.scorer, scorer.address);
  assert.equal(receipt.feedbackUri, "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/33");
  assert.match(receipt.link, /^https:\/\/sepolia\.uniscan\.xyz\/tx\/0x[0-9a-f]{64}$/);
  const [value, decimals, tag1, tag2, revoked] = await client.readContract({
    address: registries.reputation,
    abi: REPUTATION_ABI,
    functionName: "readFeedback",
    args: [BigInt(agentId), scorer.address, 1n],
  });
  assert.deepEqual(
    [value, decimals, tag1, tag2, revoked],
    [8700n, 2, "Lumen", "0x000000000000000000000000000000000000FA01", false],
  );

  const nonce = await client.getTransactionCount({ address: scorer.address });
  const again = await writer.give(score);
  assert.equal(again.txHash, receipt.txHash);
  assert.equal(await client.getTransactionCount({ address: scorer.address }), nonce, "no second transaction");

  // Another agent's score on the same identity is a new entry.
  const kit = await writer.give({ ...score, agent: "kit", value: "-150" });
  assert.equal(kit.feedbackIndex, "2");
});

test("the agent wallet cannot score itself: refused in simulation, no transaction", async () => {
  const self = writerFor(wallets.signer(owner));
  const nonce = await client.getTransactionCount({ address: agent.address });
  await assert.rejects(
    self.give({
      chain: CHAIN,
      agentId,
      agent: "nyx",
      vault: "0x000000000000000000000000000000000000fa01",
      value: "1",
      decimals: 0,
      record: { topicId: "0.0.11718992", sequenceNumber: 33 },
      snapshotHash: `0x${"00".repeat(32)}`,
    }),
    /Self-feedback not allowed/,
  );
  assert.equal(await client.getTransactionCount({ address: agent.address }), nonce);
});

test("a receipt not seen in time: the retry waits for the same transaction instead of sending a second", async () => {
  const writer = new ReputationWriter({
    scorer,
    chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC), registries } },
    receiptTimeoutMs: 1_000,
    log: () => {},
  });
  const score: ScoreFeedback = {
    chain: CHAIN,
    agentId,
    agent: "nyx",
    vault: "0x000000000000000000000000000000000000fa01",
    value: "42",
    decimals: 0,
    record: { topicId: "0.0.11718992", sequenceNumber: 64 },
    snapshotHash: `0x${"ab".repeat(32)}`,
  };
  const before = await client.getTransactionCount({ address: scorer.address });
  await rpc("evm_setAutomine", [false]);
  try {
    await assert.rejects(writer.give(score), /Timed out|timeout/i);
  } finally {
    await rpc("evm_setAutomine", [true]);
  }
  await rpc("evm_mine", []);
  const receipt = await writer.give(score);
  assert.equal(await client.getTransactionCount({ address: scorer.address }), before + 1, "one transaction in all");
  const last = await client.readContract({
    address: registries.reputation,
    abi: REPUTATION_ABI,
    functionName: "getLastIndex",
    args: [BigInt(agentId), scorer.address],
  });
  assert.equal(receipt.feedbackIndex, last.toString());
});

test("an RPC error while checking a sent transaction keeps it: no second feedback, the retry waits for the first", async () => {
  let flaky = false;
  const transport = custom(
    {
      async request({ method, params }) {
        if (flaky && method === "eth_getTransactionByHash") {
          flaky = false;
          throw new Error("502 Bad Gateway");
        }
        return rpc(method, params as unknown[]);
      },
    },
    { retryCount: 0 },
  );
  const writer = new ReputationWriter({
    scorer,
    chains: { [CHAIN]: { chain: anvilChain, transport, registries } },
    receiptTimeoutMs: 1_000,
    log: () => {},
  });
  const score: ScoreFeedback = {
    chain: CHAIN,
    agentId,
    agent: "lumen",
    vault: "0x000000000000000000000000000000000000fa02",
    value: "7",
    decimals: 0,
    record: { topicId: "0.0.11718992", sequenceNumber: 65 },
    snapshotHash: `0x${"cd".repeat(32)}`,
  };
  const before = await client.getTransactionCount({ address: scorer.address });
  await rpc("evm_setAutomine", [false]);
  try {
    await assert.rejects(writer.give(score), /Timed out|timeout/i);
    flaky = true;
    await assert.rejects(writer.give(score), /502 Bad Gateway/);
    const pending = await client.getTransactionCount({ address: scorer.address, blockTag: "pending" });
    assert.equal(pending, before + 1, "the RPC error sent nothing new");
  } finally {
    await rpc("evm_setAutomine", [true]);
  }
  await rpc("evm_mine", []);
  const receipt = await writer.give(score);
  assert.equal(await client.getTransactionCount({ address: scorer.address }), before + 1, "one transaction in all");
  assert.equal(receipt.vault, "0x000000000000000000000000000000000000fA02");
});
