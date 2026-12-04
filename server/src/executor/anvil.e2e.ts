/**
 * The executor against the real contracts on a local anvil chain (DES-826): FamiliarVault, FamiliarHook and the
 * factory deployed by the same forge scripts as the testnets, a vault whose agent is the owner's derived agent wallet,
 * and every path that sends or refuses.
 *
 *   pnpm --filter @familiar/server test:anvil      (needs anvil and forge on PATH)
 *
 * Keys and the mnemonic are generated for this run and passed to forge through its environment only; nothing is
 * printed. Each run has its own free port and chain id (3133700000 + port), so runs side by side in one worktree do not
 * share the scripts' deploy record (contracts/deployments/<chainId>.json); the record and forge's broadcast files for
 * that chain id are removed afterwards (and gitignored).
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type CouncilDecision,
  encodeOwnerSession,
  type Hex,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  ownerSessionTypedData,
} from "@familiar/shared";
import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  HttpRequestError,
  http,
  InternalRpcError,
  InvalidInputRpcError,
  type PublicClient,
  parseAbi,
  parseEther,
  parseEventLogs,
  RpcRequestError,
  TimeoutError,
  type Transport,
  zeroAddress,
} from "viem";
import { english, generateMnemonic, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { MoveIntent } from "../agents/ports.ts";
import { FAMILIAR_ERRORS } from "../agents/revert.ts";
import { chainSimulator } from "../agents/simulate.ts";
import { createHttpServer } from "../http.ts";
import { prepareVaultForAgent } from "./demo-owner.ts";
import { AGENT_WINDOW, buildMoveRequest, judgeMove } from "./encode.ts";
import { type AgentStatus, Executor, type SignatureRequestRecord } from "./executor.ts";
import { type AgentIdentity, IDENTITY_ABI } from "./identity.ts";
import { FACTORY_ABI, readVault, VAULT_ABI, type VaultSnapshot } from "./vault.ts";
import { AgentWallets } from "./wallets.ts";

const run = promisify(execFile);
const CONTRACTS = fileURLToPath(new URL("../../../contracts/", import.meta.url));
const SCRIPTS = ["DeployV4", "DeployFamiliar", "CreatePool", "CreateVault"];
/** A port free right now; the chain id below makes sure the RPC that answers on it is this run's anvil. */
const PORT = await new Promise<number>((resolve, reject) => {
  const probe = createNetServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});
const CHAIN_ID = 3_133_700_000 + PORT;
const RECORD = `${CONTRACTS}deployments/${CHAIN_ID}.json`;
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN = "unichain-sepolia" as const; // the executor's label for this chain; the chain id is this run's own
const anvilChain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const wallets = new AgentWallets(generateMnemonic(english));
const agent = wallets.of(owner.address).address;
const lines: string[] = [];
const say = (line: string) => {
  lines.push(line);
  console.log(`  ${line}`);
};

/**
 * anvil's on-disk past states, in a folder of this run's own that `after` removes. Left to anvil they go under
 * ~/.foundry/anvil/tmp, where a killed anvil leaves them (about 1 GB a run).
 */
const ANVIL_CACHE = mkdtempSync(`${tmpdir()}/familiar-anvil-`);
let anvil: ChildProcess;
let client: PublicClient;
let vault: Hex;
let factory: Hex;
let registry: Hex;
let executor: Executor;
/** The server's HTTP routes over the same executor, as the web calls them. */
let http_: Server;
let api = "";

const ownerWallet = () => createWalletClient({ account: owner, chain: anvilChain, transport: http(RPC) });

/** A fresh ERC-8004 Identity registry (the contracts' mock), deployed by the owner. */
async function deployRegistry(): Promise<Hex> {
  const artifact = JSON.parse(
    readFileSync(`${CONTRACTS}out/IdentityRegistryMock.sol/IdentityRegistryMock.json`, "utf8"),
  ) as { bytecode: { object: Hex } };
  const deploy = await ownerWallet().sendTransaction({ data: artifact.bytecode.object } as never);
  return (await client.waitForTransactionReceipt({ hash: deploy })).contractAddress as Hex;
}
const link = () => ({ [CHAIN]: { chain: anvilChain, transport: http(RPC), factory, identityRegistry: registry } });
const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never) as Promise<unknown>;
const errorName = (hex: Hex) => decodeErrorResult({ abi: FAMILIAR_ERRORS, data: hex }).errorName;

async function ownerSends(functionName: string, args: unknown[] = []): Promise<void> {
  const hash = await ownerWallet().sendTransaction({
    to: vault,
    data: encodeFunctionData({ abi: OWNER_ABI, functionName, args } as never),
  } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} by the owner`);
}

async function forge(script: string, env: Record<string, string> = {}): Promise<void> {
  try {
    await run(
      "forge",
      ["script", `script/${script}.s.sol`, "--rpc-url", RPC, "--broadcast", "--slow", "--sender", owner.address],
      // The deployer key goes to forge through its environment (vm.envUint), never on the command line.
      { cwd: CONTRACTS, env: { ...process.env, ...env, DEPLOYER_PRIVATE_KEY: ownerKey }, maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (error) {
    const out = `${(error as { stdout?: string }).stdout ?? ""}\n${(error as { stderr?: string }).stderr ?? ""}`;
    throw new Error(`forge ${script} failed:\n${out.split("\n").slice(-25).join("\n")}`);
  }
}

const OWNER_ABI = parseAbi([
  "function setTier(uint8 newTier)",
  "function setAgent(address newAgent)",
  "function invalidateNonce()",
]);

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
  // Another program took the port first: send nothing to it.
  if (id !== CHAIN_ID) throw new Error(`port ${PORT} answers with chain ${id}, not this run's anvil`);
  await rpc("anvil_setBalance", [owner.address, `0x${parseEther("1000").toString(16)}`]);
  rmSync(RECORD, { force: true });
  await forge("DeployV4");
  await forge("DeployFamiliar");
  await forge("CreatePool", { INIT_TICK: "78240" });
  // The vault's agent is the owner's derived agent wallet; the owner opens it at Tier 0 like any new vault.
  await forge("CreateVault", { AGENT_ADDRESS: agent, TIER_CEILING: "3" });
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as { demoVault: Hex; factory: Hex };
  vault = record.demoVault;
  factory = record.factory;
  assert.ok(vault && factory, `no demoVault or factory in the deploy output: ${Object.keys(record).join(", ")}`);
  // The owner sends the agent wallet its gas (decision 2, option A), and allows Tier 1.
  await ownerWallet().sendTransaction({ to: agent, value: parseEther("1") } as never);
  await ownerSends("setTier", [1]);

  registry = await deployRegistry();

  executor = new Executor({ wallets, chains: link(), log: (line) => say(`[executor] ${line}`) });
  http_ = createHttpServer({ executor });
  await new Promise<void>((resolve) => http_.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${(http_.address() as AddressInfo).port}`;
  say(`vault ${vault} (factory ${factory}) owner ${owner.address} agent wallet ${agent}`);
});

after(async () => {
  http_?.close();
  // Wait for anvil to exit before removing its states, so it writes nothing after.
  if (anvil && anvil.exitCode === null && anvil.signalCode === null) {
    const exited = new Promise((resolve) => anvil.once("exit", resolve));
    anvil.kill();
    await exited;
  }
  rmSync(ANVIL_CACHE, { recursive: true, force: true });
  rmSync(RECORD, { force: true });
  for (const script of SCRIPTS) {
    for (const dir of ["broadcast", "cache"]) {
      rmSync(`${CONTRACTS}${dir}/${script}.s.sol/${CHAIN_ID}`, { recursive: true, force: true });
    }
  }
});

const read = () => readVault(client, CHAIN, vault);
const agentNonce = () => client.getTransactionCount({ address: agent });

/** A same-width move `shift` ticks over, with a swap of `bps` of the vault's value (in the token it has more of). */
function moveIntent(v: VaultSnapshot, shift: number, bps: bigint, zeroForOne = true): MoveIntent {
  const price = Number(v.pool.sqrtPriceX96) ** 2 / 2 ** 192;
  const value1 = Number(v.holdings.amount0) * price + Number(v.holdings.amount1);
  const amountIn = zeroForOne ? (value1 * Number(bps)) / 10_000 / price : (value1 * Number(bps)) / 10_000;
  return {
    chain: CHAIN,
    vault,
    from: agent,
    to: { tickLower: v.range.tickLower + shift, tickUpper: v.range.tickUpper + shift },
    swap: { zeroForOne, amountIn: BigInt(Math.floor(amountIn)).toString(), amountUsd: 0 },
  };
}

let meeting = 0;
function decisionFor(intent: MoveIntent): CouncilDecision {
  return {
    meetingId: `anvil-${++meeting}`,
    chain: CHAIN,
    vault,
    action: "move",
    route: "execute",
    to: intent.to,
  } as CouncilDecision;
}

/** What MetaMask does with the request's eth_signTypedData_v4 JSON, here with the owner's key. */
function signApproval(typed: NonNullable<SignatureRequestRecord["move"]>["typedData"]): Promise<Hex> {
  return owner.signTypedData({
    domain: typed.domain,
    types: { Rebalance: typed.types.Rebalance },
    primaryType: "Rebalance",
    message: {
      ...typed.message,
      amountIn: BigInt(typed.message.amountIn),
      minAmountOut: BigInt(typed.message.minAmountOut),
      minSqrtPriceX96: BigInt(typed.message.minSqrtPriceX96),
      maxSqrtPriceX96: BigInt(typed.message.maxSqrtPriceX96),
      nonce: BigInt(typed.message.nonce),
      deadline: BigInt(typed.message.deadline),
    },
  });
}

const simulator = () => chainSimulator({ clients: { [CHAIN]: client }, encodeMove: (i) => executor.encodeMove(i) });

async function passCooldown(): Promise<void> {
  const v = await read();
  await rpc("evm_increaseTime", [v.limit.cooldown + 1]);
  await rpc("evm_mine", []);
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("the executor's limit check equals the vault's previewRebalance, byte for byte, at every tier", async () => {
  let compared = 0;
  const seen = new Map<string, number>();
  let seed = 7;
  const rand = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  for (const tier of [0, 1, 2, 3, 1]) {
    await ownerSends("setTier", [tier]);
    const v = await read();
    assert.equal(v.tier, tier);
    const width = v.range.tickUpper - v.range.tickLower;
    for (let i = 0; i < 30; i++) {
      const shift = Math.round(((rand() - 0.5) * 10 * width) / 10) * 10;
      const widen = rand() < 0.15 ? 10 : 0;
      const bps = BigInt(Math.floor(rand() * 6_000));
      const intent = moveIntent(v, shift, bps, rand() < 0.5);
      const m = buildMoveRequest(
        v,
        { ...intent.to, tickUpper: intent.to.tickUpper + widen },
        intent.swap,
        AGENT_WINDOW,
      );
      const ours = judgeMove(v, m);
      const [violation, swapValue, vaultValue] = (await client.readContract({
        address: vault,
        abi: VAULT_ABI,
        functionName: "previewRebalance",
        args: [m],
        blockNumber: v.blockNumber,
      })) as readonly [Hex, bigint, bigint];
      assert.equal(ours.violation, violation, `tier ${tier} shift ${shift} widen ${widen} share ${bps} bps`);
      assert.equal(ours.swapValue, swapValue);
      assert.equal(ours.vaultValue, vaultValue);
      const label = violation === "0x" ? "fits" : errorName(violation);
      seen.set(`tier ${tier} ${label}`, (seen.get(`tier ${tier} ${label}`) ?? 0) + 1);
      compared++;
    }
  }
  say(`limit check: ${compared} moves compared with previewRebalance, all identical`);
  for (const [k, n] of [...seen.entries()].sort()) say(`  ${k}: ${n}`);
  for (const outcome of ["fits", "SignatureRequired", "WidthChanged", "MoveWidthExceeded", "TierShareExceeded"]) {
    assert.ok(
      [...seen.keys()].some((k) => k.endsWith(outcome)),
      `covers ${outcome}`,
    );
  }
});

test("an in-limit move is sent by the owner's agent wallet and passes on chain", async () => {
  const before = await read();
  assert.equal(before.tier, 1);
  const intent = moveIntent(before, 50, 500n); // half a width over, a 5% swap (Tier 1 allows 10%)
  const move = await simulator().prepare(intent);
  const decision = decisionFor(intent);
  const result = await executor.execute(decision, move, { notAfter: null });
  assert.equal(result.status, "accepted", JSON.stringify(result));
  const hash = result.status === "accepted" ? (result.txHash as Hex) : "0x";
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  assert.equal(receipt.from.toLowerCase(), agent.toLowerCase(), "sent from the agent wallet");
  const [event] = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: "Rebalanced" });
  assert.equal(event?.args.mover, 0, "mover = Agent");
  const after = await read();
  assert.deepEqual(after.range, intent.to);
  const record = executor.executions()[0];
  say(
    `in-limit move sent: tx ${hash} block ${receipt.blockNumber}, share ${record?.check?.shareBps} bps of ${record?.check?.limitBps} at Tier ${record?.check?.tier}, range ${before.range.tickLower}..${before.range.tickUpper} -> ${after.range.tickLower}..${after.range.tickUpper}, mover Agent`,
  );
  // The same meeting again: the first answer, and no second transaction.
  const nonce = await agentNonce();
  assert.deepEqual(await executor.execute({ ...decision }, move, { notAfter: null }), result);
  assert.equal(await executor.handoffStatus(CHAIN, decision.meetingId), "accepted");
  assert.equal(await agentNonce(), nonce, "nothing new was sent");
});

test("an over-limit move is never sent: the executor refuses it with the vault's reason", async () => {
  // Right after a move the cooldown runs.
  let v = await read();
  const soon = moveIntent(v, 20, 100n);
  const nonce = await agentNonce();
  const cooling = await executor.execute(decisionFor(soon), await simulator().prepare(soon), { notAfter: null });
  assert.equal(cooling.status === "refused" && cooling.reason, "limit");
  say(`refused (cooldown): ${cooling.status === "refused" ? cooling.detail : ""}`);

  await passCooldown();
  v = await read();
  const big = moveIntent(v, 20, 2_000n); // 20% at Tier 1
  const refused = await executor.execute(decisionFor(big), await simulator().prepare(big), { notAfter: null });
  assert.equal(refused.status, "refused");
  assert.equal(refused.status === "refused" && refused.reason, "limit");
  assert.match(refused.status === "refused" ? refused.detail : "", /this tier may move/);
  const record = executor.executions()[0];
  assert.equal(errorName(record?.check?.violation as Hex), "TierShareExceeded");
  assert.equal(record?.check?.violation, record?.check?.previewViolation, "the executor and the vault agree");
  say(
    `refused (share ${record?.check?.shareBps} bps over ${record?.check?.limitBps}): ${refused.status === "refused" ? refused.detail : ""}`,
  );

  const far = moveIntent(v, 3 * (v.range.tickUpper - v.range.tickLower), 100n); // 3 widths at Tier 1 (1x)
  const tooFar = await executor.execute(decisionFor(far), await simulator().prepare(far), { notAfter: null });
  assert.equal(tooFar.status === "refused" && tooFar.reason, "limit");
  say(`refused (shift): ${tooFar.status === "refused" ? tooFar.detail : ""}`);
  assert.equal(await agentNonce(), nonce, "no transaction left the agent wallet");
});

test("over the limit, the owner signs the exact move and the agent wallet sends it", async () => {
  const v = await read();
  const intent = moveIntent(v, 40, 2_000n);
  const { requestId } = await executor.requestSignature({
    kind: "move",
    meetingId: `anvil-${++meeting}`,
    chain: CHAIN,
    vault,
    to: intent.to,
    toTier: null,
    swap: intent.swap,
    reasons: ["At Tier 1 the agents may move at most 10.00% of the vault"],
    revert: null,
  });
  const request = executor.signatureRequest(requestId);
  assert.equal(request?.status, "pending");
  assert.equal(request?.move?.nonce, v.nonce.toString());
  const typed = request?.move?.typedData;
  assert.ok(typed);
  say(
    `signature request ${requestId}: Rebalance ${typed.message.fromLower}..${typed.message.fromUpper} -> ${typed.message.tickLower}..${typed.message.tickUpper}, amountIn ${typed.message.amountIn}, nonce ${typed.message.nonce}, deadline ${request?.deadline}, digest ${request?.move?.digest} (= vault.rebalanceDigest)`,
  );
  // The web reads the request and posts the owner's signature back.
  const listed = (await (await fetch(`${api}/signatures?chain=${CHAIN}&vault=${vault}`)).json()) as {
    requests: SignatureRequestRecord[];
  };
  assert.equal(listed.requests[0]?.id, requestId);
  const shown = (await (await fetch(`${api}/signatures/${requestId}`)).json()) as SignatureRequestRecord;
  assert.deepEqual(shown.move?.typedData, JSON.parse(JSON.stringify(typed)));
  const signature = await signApproval(typed);
  const post = (body: unknown) =>
    fetch(`${api}/signatures/${requestId}`, { method: "POST", body: JSON.stringify(body) });
  const forged = await post({ signature: `0x${"11".repeat(65)}` });
  assert.equal(forged.status, 409);
  assert.match(((await forged.json()) as { error: string }).error, /not the vault owner's/);
  const answer = await post({ signature });
  assert.equal(answer.status, 200);
  const sent = (await answer.json()) as SignatureRequestRecord;
  assert.equal(sent.status, "sent");
  const receipt = await client.waitForTransactionReceipt({ hash: sent.txHash as Hex });
  assert.equal(receipt.status, "success");
  assert.equal(receipt.from.toLowerCase(), agent.toLowerCase());
  const [event] = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: "Rebalanced" });
  assert.equal(event?.args.mover, 2, "mover = Signature");
  assert.deepEqual((await read()).range, intent.to);
  say(
    `signed move sent by the agent wallet: tx ${sent.txHash}, mover Signature, share ${event?.args.swapValue}/${event?.args.vaultValue}`,
  );
  const twice = await post({ signature });
  assert.equal(twice.status, 409);
  assert.match(((await twice.json()) as { error: string }).error, /the request is (sent|confirmed)/);
});

test("an approval the vault moved past is superseded, and an expired one is refused", async () => {
  const v = await read();
  const intent = moveIntent(v, -40, 2_000n);
  const draft = {
    kind: "move" as const,
    meetingId: `anvil-${++meeting}`,
    chain: CHAIN,
    vault,
    to: intent.to,
    toTier: null,
    swap: intent.swap,
    reasons: [],
    revert: null,
  };
  const { requestId } = await executor.requestSignature(draft);
  assert.deepEqual(await executor.requestSignature(draft), { requestId }, "one request per meeting");
  const typed = executor.signatureRequest(requestId)?.move?.typedData;
  assert.ok(typed);
  const signature = await signApproval(typed);
  await ownerSends("invalidateNonce");
  await assert.rejects(executor.submitSignature(requestId, signature), /no longer holds/);
  assert.equal(executor.signatureRequest(requestId)?.status, "superseded");

  say("superseded: a signature made before the vault's nonce moved is not sent");

  // The owner waits past the deadline (15 minutes on): the request expires and nothing is sent.
  let clock = Date.now();
  const late = new Executor({ wallets, chains: link(), now: () => clock, log: () => {} });
  const { requestId: expiring } = await late.requestSignature({ ...draft, meetingId: `anvil-${++meeting}` });
  const lateTyped = late.signatureRequest(expiring)?.move?.typedData;
  assert.ok(lateTyped);
  const lateSignature = await signApproval(lateTyped);
  const deadline = late.signatureRequest(expiring)?.deadline as string;
  assert.ok(Date.parse(deadline) >= clock + 15 * 60 * 1000 - 1000);
  clock = Date.parse(deadline) + 1000;
  assert.equal(late.signatureRequest(expiring)?.status, "expired");
  const nonce = await agentNonce();
  await assert.rejects(late.submitSignature(expiring, lateSignature), /the request is expired/);
  assert.equal(await agentNonce(), nonce);
  say("expired: a signature request past its deadline is not sent");
});

test("answers at the same moment send one move: the same signature twice, or approvals of two requests", async () => {
  const v = await read();
  const ask = async (shift: number) => {
    const intent = moveIntent(v, shift, 2_000n);
    const { requestId } = await executor.requestSignature({
      kind: "move",
      meetingId: `anvil-${++meeting}`,
      chain: CHAIN,
      vault,
      to: intent.to,
      toTier: null,
      swap: intent.swap,
      reasons: [],
      revert: null,
    });
    const typed = executor.signatureRequest(requestId)?.move?.typedData;
    assert.ok(typed);
    return { requestId, signature: await signApproval(typed) };
  };
  const a = await ask(40);
  const b = await ask(-40);
  const post = (r: { requestId: string; signature: Hex }) =>
    fetch(`${api}/signatures/${r.requestId}`, {
      method: "POST",
      body: JSON.stringify({ signature: r.signature }),
    }).then(async (res) => ({ status: res.status, body: (await res.json()) as { status?: string; error?: string } }));
  const nonce = await agentNonce();
  // No block until mined by hand: the moment on a testnet between a send and its block, when a second move would still
  // pass simulation. A double click, and the owner's approval of a second request, arrive in it.
  await rpc("evm_setAutomine", [false]);
  let answers: Awaited<ReturnType<typeof post>>[];
  try {
    answers = await Promise.all([post(a), post(a), post(b)]);
  } finally {
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
  }
  assert.deepEqual(answers.map((x) => x.status).sort(), [200, 409, 409], JSON.stringify(answers));
  for (const x of answers.filter((x) => x.status === 409)) {
    assert.match(x.body.error ?? "", /the request is sent|another move for this vault is on its way/);
  }
  assert.equal(await agentNonce(), nonce + 1, "one transaction left the agent wallet");
  const [sent, other] = answers[2]?.status === 200 ? [b, a] : [a, b];
  await until("the sent move is confirmed", () => executor.signatureRequest(sent.requestId)?.status === "confirmed");
  const record = executor.signatureRequest(sent.requestId);
  const receipt = await client.getTransactionReceipt({ hash: record?.txHash as Hex });
  assert.equal(receipt.status, "success");
  say(
    `same moment: 3 answers (one request twice, another once) -> one move ${record?.txHash}; the others: ${answers
      .filter((x) => x.status === 409)
      .map((x) => x.body.error)
      .join(" / ")}`,
  );
  // The vault has moved on: once the move confirmed, the other approval shows superseded, and nothing more is sent.
  assert.equal(executor.signatureRequest(other.requestId)?.status, "superseded");
  assert.match(executor.signatureRequest(other.requestId)?.detail ?? "", /no longer holds/);
  await assert.rejects(executor.submitSignature(other.requestId, other.signature), /the request is superseded/);
  assert.equal(await agentNonce(), nonce + 1);
});

test("the executor sends only for the owner's own agent wallet, and only with gas to pay", async () => {
  await passCooldown();
  const other = privateKeyToAccount(generatePrivateKey()).address;
  await ownerSends("setAgent", [other]);
  let v = await read();
  const intent = moveIntent(v, 20, 300n);
  const nonce = await agentNonce();
  const wrongAgent = await executor.execute(decisionFor(intent), await simulator().prepare(intent), { notAfter: null });
  assert.equal(wrongAgent.status === "refused" && wrongAgent.reason, "other");
  assert.match(wrongAgent.status === "refused" ? wrongAgent.detail : "", /not the owner's agent wallet/);
  await ownerSends("setAgent", [agent]);

  const funds = await client.getBalance({ address: agent });
  await rpc("anvil_setBalance", [agent, "0x3e8"]);
  v = await read();
  const poor = moveIntent(v, 20, 300n);
  const broke = await executor.execute(decisionFor(poor), await simulator().prepare(poor), { notAfter: null });
  assert.equal(broke.status === "refused" && broke.reason, "other");
  assert.match(broke.status === "refused" ? broke.detail : "", /needs about .* ETH for gas; the owner sends gas to it/);
  say(`refused (gas): ${broke.status === "refused" ? broke.detail : ""}`);
  await rpc("anvil_setBalance", [agent, `0x${funds.toString(16)}`]);

  const expired = await executor.execute(decisionFor(poor), await simulator().prepare(poor), {
    notAfter: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(expired.status === "refused" && expired.reason, "expired");
  assert.equal(await agentNonce(), nonce, "nothing was sent");
});

test("the agent wallet registers itself as the agent's ERC-8004 identity, once, when its owner asks", async () => {
  // The web asks with the owner's session for the vault: signed once, checked against the vault's owner on chain.
  const signed = async (vaultAddress: Hex, by = owner) => {
    const session = newOwnerSession(by.address, CHAIN, vaultAddress);
    const signature = await by.signTypedData(ownerSessionTypedData(session));
    return encodeOwnerSession({ ...session, signature });
  };
  const register = (session?: string) =>
    fetch(`${api}/agents/${owner.address}/identity`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(session ? { [OWNER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ chain: CHAIN }),
    });
  const before = await agentNonce();
  const someone = privateKeyToAccount(generatePrivateKey());
  assert.equal((await register()).status, 401);
  assert.equal((await register(await signed(vault, someone))).status, 403, "someone else's session for the vault");
  assert.equal((await register(await signed(owner.address))).status, 403, "an address the factory did not make");
  assert.equal(await agentNonce(), before, "nothing sent without the owner's session");
  const res = await register(await signed(vault));
  assert.equal(res.status, 200);
  const { identities } = (await res.json()) as { identities: AgentIdentity[] };
  const identity = identities[0];
  assert.ok(identity);
  assert.equal(identity.address, agent);
  assert.equal(identity.agentId, "0");
  assert.ok(identity.txHash);
  const holder = await client.readContract({
    address: registry,
    abi: IDENTITY_ABI,
    functionName: "ownerOf",
    args: [0n],
  });
  assert.equal(holder, agent);
  const nonce = await agentNonce();
  const again = await new Executor({ wallets, chains: link(), log: () => {} }).registerIdentity(CHAIN, owner.address);
  assert.equal(again.agentId, "0", "found again from the Registered log");
  assert.equal(again.txHash, null);
  assert.equal(await agentNonce(), nonce, "not registered twice");
  say(`ERC-8004: agent wallet ${agent} registered as agent ${identity.agentId}, tx ${identity.txHash}`);
  // The vault page reads the agent wallet: its gas and identity on the chain.
  const shown = (await (await fetch(`${api}/agents/${owner.address}`)).json()) as AgentStatus;
  assert.equal(shown.agent, agent);
  const here = shown.chains[0];
  assert.ok(here && "balance" in here);
  assert.equal(here.registered, true);
  assert.equal(here.agentId, "0");
  assert.ok(BigInt(here.balance) > 0n);
  say(`GET /agents/${owner.address}: agent ${shown.agent}, ${here.balanceText}, ERC-8004 agent ${here.agentId}`);
  // A server that did not register it (another process, a restart) finds the id in the registry's log.
  const fresh = await new Executor({ wallets, chains: link(), log: () => {} }).agentStatus(owner.address);
  assert.equal(fresh.chains[0] && "agentId" in fresh.chains[0] && fresh.chains[0].agentId, "0");
  // Registration comes with a vault: an address without one gets nothing.
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  await assert.rejects(executor.registerIdentity(CHAIN, stranger), /has no Familiar vault yet/);
});

test("a vault another factory made is never acted for, even when it names the owner's agent wallet", async () => {
  // A second factory (same pool manager) and a vault from it on a hookless pool of the same tokens.
  const v = await read();
  const artifact = JSON.parse(
    readFileSync(`${CONTRACTS}out/FamiliarVaultFactory.sol/FamiliarVaultFactory.json`, "utf8"),
  ) as {
    abi: unknown[];
    bytecode: { object: Hex };
    deployedBytecode: { linkReferences: Record<string, Record<string, { start: number }[]>> };
  };
  // The factory links the FamiliarVaultDeployer library: take its address from the deployed factory's code.
  const at =
    artifact.deployedBytecode.linkReferences["src/FamiliarVaultDeployer.sol"]?.FamiliarVaultDeployer?.[0]?.start;
  assert.ok(at !== undefined);
  const code = (await client.getCode({ address: factory })) as Hex;
  const library = code.slice(2 + at * 2, 2 + at * 2 + 40);
  const deploy = await ownerWallet().deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object.replace(/__\$[0-9a-f]{34}\$__/g, library) as Hex,
    args: [v.pool.manager, owner.address, [1800, 900, 300]],
  } as never);
  const otherFactory = (await client.waitForTransactionReceipt({ hash: deploy })).contractAddress as Hex;
  const key = { currency0: v.pool.token0, currency1: v.pool.token1, fee: 500, tickSpacing: 10, hooks: zeroAddress };
  const init = await ownerWallet().writeContract({
    address: v.pool.manager,
    abi: parseAbi([
      "function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)",
    ]),
    functionName: "initialize",
    args: [key, v.pool.sqrtPriceX96],
  } as never);
  await client.waitForTransactionReceipt({ hash: init });
  const create = await ownerWallet().writeContract({
    address: otherFactory,
    abi: artifact.abi,
    functionName: "createVault",
    args: [key, v.range.tickLower, v.range.tickUpper, agent, 3, 0n, 0n],
  } as never);
  const receipt = await client.waitForTransactionReceipt({ hash: create });
  assert.equal(receipt.status, "success");
  const fake = (await client.readContract({
    address: otherFactory,
    abi: FACTORY_ABI,
    functionName: "vaultsOf",
    args: [owner.address],
  })) as readonly Hex[];
  const outsider = fake[0] as Hex;
  const snapshot = await readVault(client, CHAIN, outsider);
  assert.equal(snapshot.owner, owner.address);
  assert.equal(snapshot.agent, agent, "it names the owner's agent wallet");

  const intent = { ...moveIntent(snapshot, 20, 0n), vault: outsider };
  const nonce = await agentNonce();
  const result = await executor.execute(
    { ...decisionFor(intent), vault: outsider },
    await simulator().prepare(intent),
    { notAfter: null },
  );
  assert.equal(result.status === "refused" && result.reason, "other");
  assert.match(result.status === "refused" ? result.detail : "", /is not a vault of the Familiar factory/);
  await assert.rejects(
    executor.requestSignature({
      kind: "move",
      meetingId: `anvil-${++meeting}`,
      chain: CHAIN,
      vault: outsider,
      to: intent.to,
      toTier: null,
      swap: intent.swap,
      reasons: [],
      revert: null,
    }),
    /is not a vault of the Familiar factory/,
  );
  assert.equal(await agentNonce(), nonce, "nothing was sent for it");
  say(`refused (not our factory's vault): ${result.status === "refused" ? result.detail : ""}`);
});

/** What the RPC as the executor sees it gets wrong, set per scene. */
interface Fault {
  /** The next eth_sendRawTransaction: refused, taken but answered with an error, taken with the answer lost, or lost. */
  send: "none" | "refused" | "refused-but-taken" | "answer-lost" | "lost";
  /** eth_getTransactionByHash answers "not found" this many more times (a relay's lag). */
  hideLookups: number;
  lookups: number;
  /** eth_getTransactionReceipt fails with HTTP 429 this many more times. */
  receiptErrors: number;
  /** eth_getLogs refuses a range of more blocks than this (the Hedera relay caps it). */
  logRange: bigint | null;
  logQueries: number;
  /** eth_call at a past block: answered (an archive node, as both testnets' public RPCs) or refused (a pruned node). */
  pastReads: "answered" | "refused";
  pastReadCount: number;
}

const calm = (): Fault => ({
  send: "none",
  hideLookups: 0,
  lookups: 0,
  receiptErrors: 0,
  logRange: null,
  logQueries: 0,
  pastReads: "answered",
  pastReadCount: 0,
});

/** The anvil RPC with `fault`'s failures, and without viem's retries (they would hide them). */
function shaky(fault: Fault): Transport {
  return (options) => {
    const inner = http(RPC)(options);
    return {
      ...inner,
      async request(args: { method: string; params?: unknown }, more?: unknown) {
        const answer = (code: number, message: string) =>
          new RpcRequestError({ body: {}, error: { code, message }, url: RPC, status: 200 });
        if (args.method === "eth_getTransactionByHash") {
          fault.lookups++;
          if (fault.hideLookups > 0) {
            fault.hideLookups--;
            return null;
          }
        }
        if (args.method === "eth_getTransactionReceipt" && fault.receiptErrors > 0) {
          fault.receiptErrors--;
          throw new HttpRequestError({ url: RPC, status: 429, details: "Too Many Requests" });
        }
        if (args.method === "eth_getLogs" && fault.logRange !== null) {
          fault.logQueries++;
          const [filter] = args.params as [{ fromBlock?: Hex; toBlock?: Hex }];
          const from = BigInt(filter.fromBlock ?? "0x0");
          const to = filter.toBlock?.startsWith("0x")
            ? BigInt(filter.toBlock)
            : await client.getBlockNumber({ cacheTime: 0 });
          if (to - from + 1n > fault.logRange) {
            throw new InvalidInputRpcError(answer(-32000, `exceeded max block range of ${fault.logRange}`));
          }
        }
        if (args.method === "eth_call") {
          const [, block] = args.params as [unknown, string | undefined];
          if (block?.startsWith("0x")) {
            fault.pastReadCount++;
            if (fault.pastReads === "refused") throw new InternalRpcError(answer(-32603, "missing trie node"));
          }
        }
        if (args.method === "eth_sendRawTransaction" && fault.send !== "none") {
          const mode = fault.send;
          fault.send = "none";
          if (mode === "refused") throw new InvalidInputRpcError(answer(-32000, "nonce too low"));
          // Lost on the way: the node never gets it, and no answer comes back.
          if (mode === "lost") throw new TimeoutError({ body: {}, url: RPC });
          await inner.request(args as never, more as never);
          if (mode === "refused-but-taken") throw new InternalRpcError(answer(-32603, "request timed out"));
          throw new HttpRequestError({ url: RPC, status: 502, details: "Bad Gateway" });
        }
        return inner.request(args as never, more as never);
      },
    } as ReturnType<Transport>;
  };
}

/** A move from the vault as it is now, `shift` ticks over, selling the token it holds more of. */
async function nextMove(shift = 20): Promise<MoveIntent> {
  const v = await read();
  const price = Number(v.pool.sqrtPriceX96) ** 2 / 2 ** 192;
  return moveIntent(v, shift, 300n, Number(v.holdings.amount0) * price >= Number(v.holdings.amount1));
}

test("a send whose answer is lost counts as sent; only a node's refusal of a hash it never shows counts as not sent", async () => {
  const fault = calm();
  const ex = new Executor({
    wallets,
    chains: { [CHAIN]: { chain: anvilChain, transport: shaky(fault), factory, identityRegistry: registry } },
    sendLookupDelaysMs: [20, 40],
    log: (line) => say(`[executor] ${line}`),
  });
  const attempt = async () => {
    await passCooldown();
    const intent = await nextMove();
    return ex.execute(decisionFor(intent), await simulator().prepare(intent), { notAfter: null });
  };

  // The node answered "no" and never shows the hash: not sent.
  let nonce = await agentNonce();
  fault.send = "refused";
  fault.lookups = 0;
  const refused = await attempt();
  assert.equal(refused.status === "refused" && refused.reason, "other");
  assert.match(refused.status === "refused" ? refused.detail : "", /the RPC refused the transaction: .*nonce too low/);
  assert.equal(fault.lookups, 3, "looked up now and after each delay");
  assert.equal(await agentNonce(), nonce);
  say(`send refused by the node: ${refused.status === "refused" ? refused.detail : ""}`);

  // The node took it but answered with an error, and shows it only on the third lookup: sent.
  fault.send = "refused-but-taken";
  fault.hideLookups = 2;
  const taken = await attempt();
  assert.equal(taken.status, "accepted", JSON.stringify(taken));
  const takenHash = taken.status === "accepted" ? (taken.txHash as Hex) : "0x";
  assert.equal((await client.waitForTransactionReceipt({ hash: takenHash })).status, "success");
  assert.equal(await agentNonce(), nonce + 1);
  say(`send answered with an error but taken (shown on the 3rd lookup): accepted, ${takenHash}`);
  await until("the taken move settles", () => ex.executions()[0]?.status === "confirmed");

  // A gateway error after the node took it: no answer, so it counts as sent, and it is.
  nonce = await agentNonce();
  fault.send = "answer-lost";
  const lost = await attempt();
  assert.equal(lost.status, "accepted", JSON.stringify(lost));
  const lostHash = lost.status === "accepted" ? (lost.txHash as Hex) : "0x";
  assert.equal((await client.waitForTransactionReceipt({ hash: lostHash })).status, "success");
  assert.equal(await agentNonce(), nonce + 1);
  say(`send whose answer was lost (502): accepted, ${lostHash}`);
});

/** An executor on the shaky RPC that polls every half second (a 200 ms block time). */
function shakyExecutor(fault: Fault, options: { registry?: Hex; receiptTimeoutMs: number }): Executor {
  const chain = { ...anvilChain, blockTime: 200 };
  return new Executor({
    wallets,
    chains: { [CHAIN]: { chain, transport: shaky(fault), factory, identityRegistry: options.registry ?? registry } },
    receiptTimeoutMs: options.receiptTimeoutMs,
    receiptRetryMs: 50,
    log: (line) => say(`[executor] ${line}`),
  });
}

test("a sent move holds its vault until the chain answers: through RPC errors until it lands, or until the node shows it never arrived", async () => {
  const fault = calm();
  const ex = shakyExecutor(fault, { receiptTimeoutMs: 3_000 });
  const ready = async (shift: number) => {
    const intent = await nextMove(shift);
    return { intent, move: await simulator().prepare(intent) };
  };
  const go = (r: Awaited<ReturnType<typeof ready>>) => ex.execute(decisionFor(r.intent), r.move, { notAfter: null });
  const hashOf = (result: Awaited<ReturnType<typeof go>>) => (result.status === "accepted" && result.txHash) || "none";
  const recordOf = (hash: string) => ex.executions().find((r) => r.txHash === hash);

  // The move waits in the pool (no block until mined by hand) while the RPC answers every receipt query with 429.
  await passCooldown();
  let nonce = await agentNonce();
  const first = await ready(20);
  const second = await ready(-20);
  await rpc("evm_setAutomine", [false]);
  let sent: Awaited<ReturnType<typeof go>>;
  let held: Awaited<ReturnType<typeof go>>;
  try {
    fault.receiptErrors = Number.POSITIVE_INFINITY;
    sent = await go(first);
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    const hash = hashOf(sent);
    await until("the receipt query failed", () => /^no receipt yet: /.test(recordOf(hash)?.detail ?? ""));
    held = await go(second);
  } finally {
    fault.receiptErrors = 0;
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
  }
  assert.equal(held.status === "refused" && held.reason, "other");
  assert.match(held.status === "refused" ? held.detail : "", /another move for this vault is on its way/);
  await until("the first move is confirmed", () => recordOf(hashOf(sent))?.status === "confirmed");
  assert.equal(recordOf(hashOf(sent))?.detail, null, "the failed waits leave no note on the confirmed move");
  assert.equal(await agentNonce(), nonce + 1, "one move left the agent wallet");
  say(`receipt queries failing (429): the vault waited for ${hashOf(sent)}; a second move was refused meanwhile`);

  // A send lost on the way (no answer, and the node never got it) counts as sent until the receipt wait ends and the
  // node does not know the hash; then the vault is free again.
  await passCooldown();
  nonce = await agentNonce();
  fault.send = "lost";
  const lost = await go(await ready(20));
  assert.equal(lost.status, "accepted", JSON.stringify(lost));
  const blocked = await go(await ready(-20));
  assert.match(blocked.status === "refused" ? blocked.detail : "", /another move for this vault is on its way/);
  await until("the lost move is given up", () => recordOf(hashOf(lost))?.status === "refused");
  assert.equal(recordOf(hashOf(lost))?.detail, "the transaction never reached the chain, so nothing was sent");
  const next = await go(await ready(-20));
  assert.equal(next.status, "accepted", JSON.stringify(next));
  await until("the next move is confirmed", () => recordOf(hashOf(next))?.status === "confirmed");
  assert.equal(await agentNonce(), nonce + 1, "only the next move took a nonce");
  say(`send lost on the way: ${hashOf(lost)} given up after the receipt wait; the next move ${hashOf(next)} went`);
});

test("a registration whose receipt was not seen is waited on, not sent again; its agent id is found under a log range cap", async () => {
  const fault = calm();
  const fresh = await deployRegistry();
  const ex = shakyExecutor(fault, { registry: fresh, receiptTimeoutMs: 5_000 });
  const nonce = await agentNonce();
  await rpc("evm_setAutomine", [false]);
  let identity: AgentIdentity;
  try {
    fault.receiptErrors = Number.POSITIVE_INFINITY;
    await assert.rejects(ex.registerIdentity(CHAIN, owner.address), /HTTP request failed/);
    fault.receiptErrors = 0;
    // Asked again while the first is still in the pool: the registry shows no identity yet, so only the hash kept from
    // the first call stops a second registration.
    const again = ex.registerIdentity(CHAIN, owner.address);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rpc("evm_mine", []);
    identity = await again;
  } finally {
    fault.receiptErrors = 0;
    await rpc("evm_setAutomine", [true]);
  }
  assert.ok(identity.txHash);
  assert.equal(identity.agentId, "0");
  assert.equal(await agentNonce(), nonce + 1, "registered once");
  const held = await client.readContract({
    address: fresh,
    abi: IDENTITY_ABI,
    functionName: "balanceOf",
    args: [agent],
  });
  assert.equal(held, 1n);
  say(`registration with its receipt unseen: the second call waited on ${identity.txHash}; one identity`);

  // The registration 2,500 blocks back, an RPC that caps a log query at 1,000 blocks (as the Hedera relay and
  // Unichain's public RPC do) and a new server with nothing cached showing the vault page: the id is found. The block
  // where the wallet's identity count turned positive is found by reading past blocks and only its window searched;
  // anvil does not always keep a past block's state, and then the newest windows are searched (the executor unit test
  // pins the past-read path on an RPC that keeps them, as both testnets' public RPCs do).
  await rpc("anvil_mine", ["0x9c4"]);
  const capped = { ...calm(), logRange: 1_000n };
  const status = await shakyExecutor(capped, { registry: fresh, receiptTimeoutMs: 5_000 }).agentStatus(owner.address);
  const here = status.chains[0];
  assert.ok(here && "agentId" in here);
  assert.equal(here.registered, true);
  assert.equal(here.agentId, "0");
  assert.ok(capped.pastReadCount > 0, "past blocks read first");
  const path = capped.logQueries === 2 ? "one window" : `${capped.logQueries - 1} windows (past state missing)`;
  assert.ok(capped.logQueries === 2 || capped.logQueries === 4, `${capped.logQueries} log queries`);
  say(`log range capped: agent id ${here.agentId} found with ${capped.pastReadCount} past reads and ${path}`);

  // A pruned node that cannot read past blocks: the newest windows are searched one by one.
  const pruned = { ...calm(), logRange: 1_000n, pastReads: "refused" as const };
  const found = await shakyExecutor(pruned, { registry: fresh, receiptTimeoutMs: 5_000 }).registerIdentity(
    CHAIN,
    owner.address,
  );
  assert.equal(found.agentId, "0");
  assert.equal(found.txHash, null);
  assert.equal(pruned.logQueries, 4, "the whole history (refused), then three 1,000-block windows back");
  assert.equal(await agentNonce(), nonce + 1);
  say(`log range capped, past blocks unread: agent id ${found.agentId} found in the third window back`);
});

test("the owner's setup brings a vault to its agent wallet once: tier, agent and gas, then sends nothing", async () => {
  // A vault as the testnet deploy leaves it: Tier 0, its owner as its agent.
  await ownerSends("setAgent", [owner.address]);
  await ownerSends("setTier", [0]);
  const gas = (await client.getBalance({ address: agent })) + parseEther("0.5");
  const setup = { client, wallet: ownerWallet(), factory, vault, agent, tier: 1, gas };
  const steps = await prepareVaultForAgent(setup);
  assert.deepEqual(
    steps.map((s) => [s.step, s.value]),
    [
      ["setTier", 0n],
      ["setAgent", 0n],
      ["gas", parseEther("0.5")],
    ],
  );
  const v = await read();
  assert.equal(v.tier, 1);
  assert.equal(v.agent.toLowerCase(), agent.toLowerCase());
  assert.equal(await client.getBalance({ address: agent }), gas);
  const sent = await client.getTransactionCount({ address: owner.address });
  assert.deepEqual(await prepareVaultForAgent(setup), []);
  assert.equal(await client.getTransactionCount({ address: owner.address }), sent);
  // An address the factory did not make is refused before anything is read from it or sent.
  await assert.rejects(
    prepareVaultForAgent({ ...setup, vault: owner.address, tier: 2 }),
    /is not a vault of the factory/,
  );
  assert.equal(await client.getTransactionCount({ address: owner.address }), sent);
  // Someone else's key changes nothing.
  const stranger = createWalletClient({
    account: privateKeyToAccount(generatePrivateKey()),
    chain: anvilChain,
    transport: http(RPC),
  });
  await assert.rejects(prepareVaultForAgent({ ...setup, wallet: stranger, tier: 2 }), /the vault's owner is/);
  assert.equal((await read()).tier, 1);
});
