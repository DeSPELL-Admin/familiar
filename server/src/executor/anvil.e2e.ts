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
  type ReferencePrice,
  type RevertedMove,
} from "@familiar/shared";
import {
  createPublicClient,
  createWalletClient,
  custom,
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
  parseGwei,
  RpcRequestError,
  TimeoutError,
  type Transport,
  zeroAddress,
} from "viem";
import { english, generateMnemonic, generatePrivateKey, type LocalAccount, privateKeyToAccount } from "viem/accounts";
import type { MoveIntent } from "../agents/ports.ts";
import { decodeRevert, errorSummary, FAMILIAR_ERRORS, revertDataFromError } from "../agents/revert.ts";
import { chainSimulator } from "../agents/simulate.ts";
import { createHttpServer } from "../http.ts";
import { PoolDriver } from "../replayer/driver.ts";
import { ViemScorerChain } from "../scorer/chain.ts";
import { prepareVaultForAgent } from "./demo-owner.ts";
import { AGENT_WINDOW, buildMoveRequest, encodeRebalance, judgeMove, SIGNATURE_WINDOW } from "./encode.ts";
import {
  type AgentStatus,
  type ExecutionRecord,
  Executor,
  type FitPlan,
  GAS_HEADROOM,
  type OwnerMovePlan,
  type OwnerMoveResult,
  type SignatureRequestRecord,
} from "./executor.ts";
import { type AgentIdentity, IDENTITY_ABI } from "./identity.ts";
import { type PoolTokens, quoteOf, swapInto } from "./plan.ts";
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
const mnemonic = generateMnemonic(english);
const wallets = new AgentWallets(mnemonic);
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
/** The reference price the executor reads for the pool (the replayer's, on a testnet); the tests set it. */
let truth: ReferencePrice | null = null;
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

  executor = new Executor({
    wallets,
    chains: link(),
    reference: { read: () => truth },
    log: (line) => say(`[executor] ${line}`),
  });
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

/** The owner's session for a vault as the web signs it once (`X-Familiar-Session`), here with `by`'s key. */
async function sessionFor(vaultAddress: Hex = vault, by: LocalAccount = owner): Promise<string> {
  const session = newOwnerSession(by.address, CHAIN, vaultAddress);
  const signature = await by.signTypedData(ownerSessionTypedData(session));
  return encodeOwnerSession({ ...session, signature });
}

/** The header the signature card sends with a reject or a shrink to fit (DES-861): the owner's session for the vault. */
const asOwner = async (): Promise<Record<string, string>> => ({ [OWNER_SESSION_HEADER]: await sessionFor() });

/** What MetaMask does with the request's eth_signTypedData_v4 JSON, here with the owner's key (or `by`'s). */
function signApproval(
  typed: NonNullable<SignatureRequestRecord["move"]>["typedData"],
  by: LocalAccount = owner,
): Promise<Hex> {
  return by.signTypedData({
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

const HOOK_EVENTS = parseAbi([
  "event VaultRangeRecorded(address indexed vault, int24 tickLower, int24 tickUpper, bool moved, bool approved)",
]);

/** The pool's tokens as the card names them. */
async function poolTokens(v: VaultSnapshot): Promise<PoolTokens> {
  const symbol = (address: Hex) =>
    client.readContract({
      address,
      abi: parseAbi(["function symbol() view returns (string)"]),
      functionName: "symbol",
    });
  const [symbol0, symbol1] = await Promise.all([symbol(v.pool.token0), symbol(v.pool.token1)]);
  return {
    token0: { address: v.pool.token0, symbol: symbol0, decimals: 18 },
    token1: { address: v.pool.token1, symbol: symbol1, decimals: 18 },
    quote: quoteOf(symbol0, symbol1),
  };
}

/**
 * The owner re-centres the vault on the pool price with a full rebalancing swap (an owner move, no limits), so its
 * holdings match its range again, as after any council move. Earlier tests moved it with test-sized swaps.
 */
/** The owner moves the range back around the pool price (at `keepWidth` ticks wide, else its own width). */
async function recentre(keepWidth?: number): Promise<void> {
  const v = await read();
  const width = keepWidth ?? v.range.tickUpper - v.range.tickLower;
  const spacing = v.pool.tickSpacing;
  const lower = Math.round((v.pool.tick - width / 2) / spacing) * spacing;
  const to = { tickLower: lower, tickUpper: lower + width };
  const m = buildMoveRequest(v, to, swapInto(v, await poolTokens(v), to), SIGNATURE_WINDOW);
  const data = encodeRebalance(m);
  // With the executor's headroom, not the bare estimate: anvil mines blocks in the same second, and a move estimated in
  // the second of the last move runs out of gas when it lands in the next (DES-864, the test below).
  const gas = await client.estimateGas({ account: owner, to: vault, data }).catch((error: unknown) => {
    const revert = revertDataFromError(error);
    throw new Error(`the owner's re-centre reverts: ${revert ? decodeRevert(revert).reason : errorSummary(error)}`);
  });
  const hash = await ownerWallet().sendTransaction({ to: vault, data, gas: GAS_HEADROOM(gas) } as never);
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success", "the owner re-centres");
}

test("a move estimated in the second of the vault's last move falls short a second later; the executor's headroom covers it", async () => {
  // Writing lastMoveAt (the vault's, and the hook's record) with the time it already holds costs less than a new time,
  // and anvil mines blocks in the same second and estimates against the current one. This is how the owner's
  // re-centre above reverted now and then (DES-864): sent with the bare estimate, mined a second later.
  const lastMoveAt = async () =>
    client.readContract({
      address: vault,
      abi: parseAbi(["function lastMoveAt() view returns (uint64)"]),
      functionName: "lastMoveAt",
    });
  for (let attempt = 0; attempt < 5; attempt++) {
    await recentre();
    const v = await read();
    // The same range, no swap: still a move, so it writes lastMoveAt.
    const data = encodeRebalance(buildMoveRequest(v, v.range, { zeroForOne: true, amountIn: 0n }, SIGNATURE_WINDOW));
    const last = await lastMoveAt();
    const sameSecond = await client.estimateGas({ account: owner, to: vault, data });
    await rpc("evm_increaseTime", [1]);
    const nextSecond = await client.estimateGas({ account: owner, to: vault, data });
    // The second turned before the first estimate: both priced a new time. Try again from a fresh move.
    if (sameSecond === nextSecond) continue;
    assert.ok(nextSecond > sameSecond, `${nextSecond} > ${sameSecond}`);
    const bare = await ownerWallet().sendTransaction({ to: vault, data, gas: sameSecond } as never);
    const short = await client.waitForTransactionReceipt({ hash: bare });
    assert.equal(short.status, "reverted", "the bare estimate runs out of gas a second later");
    assert.equal(short.gasUsed, sameSecond);
    assert.equal(await lastMoveAt(), last, "nothing moved");
    const covered = await ownerWallet().sendTransaction({ to: vault, data, gas: GAS_HEADROOM(sameSecond) } as never);
    const landed = await client.waitForTransactionReceipt({ hash: covered });
    assert.equal(landed.status, "success", "the executor's headroom covers it");
    assert.ok((await lastMoveAt()) > last);
    say(
      `move gas: estimated ${sameSecond} in the last move's second, ${nextSecond} a second later; the bare estimate ran out of gas, ×1.2 (${GAS_HEADROOM(sameSecond)}) landed using ${landed.gasUsed}`,
    );
    return;
  }
  assert.fail("each first estimate came after the second turned");
});

let driver: PoolDriver | null = null;
/** The owner's swaps through the pool's test router (the replayer's driver): they move the pool price like any trader. */
async function poolDriver(): Promise<PoolDriver> {
  if (driver) return driver;
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as {
    poolManager: Hex;
    swapRouter: Hex;
    modifyLiquidityRouter: Hex;
    baseToken: Hex;
  };
  const v = await read();
  for (const token of [v.pool.token0, v.pool.token1]) {
    const hash = await ownerWallet().writeContract({
      address: token,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [owner.address, 10n ** 30n],
    });
    await client.waitForTransactionReceipt({ hash });
  }
  const { token0, token1, fee, tickSpacing, hooks } = v.pool;
  driver = new PoolDriver({
    pool: {
      chain: CHAIN,
      key: { currency0: token0, currency1: token1, fee, tickSpacing, hooks },
      decimals0: 18,
      decimals1: 18,
      base: token0.toLowerCase() === record.baseToken.toLowerCase() ? "currency0" : "currency1",
      poolManager: record.poolManager,
      swapRouter: record.swapRouter,
      liquidityRouter: record.modifyLiquidityRouter,
    },
    publicClient: client as never,
    walletClient: ownerWallet() as never,
    maxInput: { currency0: 10n ** 28n, currency1: 10n ** 28n },
    deadband: 1e-9,
  });
  await driver.ensureApprovals();
  return driver;
}

/** The reference agrees with the pool now, as the replay price does when nobody pushed the pool; returns it. */
async function referenceAtPool(): Promise<number> {
  const price = (await (await poolDriver()).read()).referencePrice;
  truth = { source: "mainnet-replay", price, at: new Date().toISOString() };
  return price;
}

type FitAnswer = { fit: FitPlan | null; reason: string | null; error?: string };
const fitOf = async (id: string, to?: { tickLower: number; tickUpper: number }) => {
  const headers = await asOwner();
  const res = await fetch(
    `${api}/signatures/${id}/fit`,
    to ? { method: "POST", headers, body: JSON.stringify({ to }) } : { headers },
  );
  return { status: res.status, body: (await res.json()) as FitAnswer & Partial<SignatureRequestRecord> };
};

/** An over-limit move request as Kit makes it after Nyx's simulation reverts (DES-829's card). */
async function overLimitRequest(shift: number, bps: bigint, by: Executor = executor): Promise<SignatureRequestRecord> {
  const v = await read();
  const intent = moveIntent(v, shift, bps);
  const simulated = await simulator().simulate(await simulator().prepare(intent));
  assert.equal(simulated.ok, false, "the agent's move alone reverts");
  const { requestId } = await by.requestSignature({
    kind: "move",
    meetingId: `anvil-${++meeting}`,
    chain: CHAIN,
    vault,
    to: intent.to,
    toTier: null,
    swap: intent.swap,
    reasons: [],
    revert: simulated.ok ? null : decodeRevert(simulated.data),
  });
  const record = by.signatureRequest(requestId);
  assert.ok(record);
  return record;
}

test("the card's numbers: chain id, tier and the move's view come from the executor's limit check", async () => {
  await recentre();
  await passCooldown();
  const request = await overLimitRequest(150, 2_000n);
  assert.equal(request.chainId, CHAIN_ID);
  assert.equal(request.fromTier, 1);
  // 0.75 of the 200-tick width with a 20% swap: the share is what Tier 1 (10%) refuses.
  assert.equal(request.revert?.error, "TierShareExceeded");
  const view = request.move?.view;
  assert.ok(view);
  assert.equal(view.base, "tETH");
  assert.equal(view.quote, "tUSD");
  assert.equal(view.violation?.error, "TierShareExceeded");
  assert.ok(view.swap > view.swapMax, JSON.stringify(view));
  assert.equal(view.shift, 0.75);
  assert.equal(view.shiftMax, 1);
  assert.equal(view.limitBps, 1000);
  assert.ok(view.from.min < view.price && view.price < view.from.max, JSON.stringify(view));
  say(
    `card view ${request.id}: ${view.base}/${view.quote} at ${view.price.toFixed(2)}, ${view.from.min.toFixed(2)}–${view.from.max.toFixed(2)} -> ${view.to.min.toFixed(2)}–${view.to.max.toFixed(2)}, swap ${view.swap.toFixed(2)} of max ${view.swapMax.toFixed(2)}, shift ${view.shift}× of ${view.shiftMax}×, ${view.violation?.error}`,
  );
});

test("when the pool's tokens do not answer, the request is still made: no card numbers, and the owner signs the exact move", async () => {
  // symbol() and decimals() fail, as on a flaky RPC; every other call goes to the chain.
  const tokenCalls = ["0x95d89b41", "0x313ce567"];
  const flaky = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      const call = (params?.[0] ?? {}) as { data?: string; input?: string };
      const data = method === "eth_call" ? (call.data ?? call.input ?? "") : "";
      if (tokenCalls.some((selector) => data.startsWith(selector))) throw new Error("the token did not answer");
      return client.request({ method, params } as never);
    },
  });
  const blind = new Executor({
    wallets,
    chains: { [CHAIN]: { ...link()[CHAIN], transport: flaky } },
    reference: { read: () => truth },
    log: () => {},
  });
  await recentre();
  await passCooldown();
  const intent = moveIntent(await read(), 150, 2_000n);
  const { requestId } = await blind.requestSignature({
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
  const request = blind.signatureRequest(requestId);
  assert.ok(request?.move);
  assert.equal(request.move.view, null, "no numbers for the card");
  assert.equal(request.move.overLimit, true);
  const sent = await blind.submitSignature(requestId, await signApproval(request.move.typedData));
  const receipt = await client.waitForTransactionReceipt({ hash: sent.txHash as Hex });
  const [event] = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: "Rebalanced" });
  assert.equal(event?.args.mover, 2, "mover = Signature");
  assert.deepEqual((await read()).range, intent.to);
  say(`no token answers: ${requestId} made without card numbers, signed and sent (tx ${sent.txHash})`);
});

test("the owner rejects: nothing is sent, and the request takes no signature or shrink after", async () => {
  const request = await overLimitRequest(150, 2_000n);
  const typed = request.move?.typedData;
  assert.ok(typed);
  const signature = await signApproval(typed);
  const nonce = await agentNonce();
  const rejected = await fetch(`${api}/signatures/${request.id}/reject`, { method: "POST", headers: await asOwner() });
  assert.equal(rejected.status, 200);
  assert.equal(((await rejected.json()) as SignatureRequestRecord).status, "rejected");
  const late = await fetch(`${api}/signatures/${request.id}`, { method: "POST", body: JSON.stringify({ signature }) });
  assert.equal(late.status, 409);
  assert.match(((await late.json()) as { error: string }).error, /the request is rejected/);
  assert.equal((await fetch(`${api}/signatures/${request.id}/fit`, { headers: await asOwner() })).status, 409);
  assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
  say(`rejected ${request.id}: no transaction, later answers refused`);
});

test("shrink to fit: the agent sends the largest in-limit move toward the plan alone, and the hook passes it", async () => {
  // Tier 2 (25%, two widths): the test range is narrow (200 ticks, about ±1%), so at Tier 1 a shift of one or two
  // tick spacings already takes the whole 10%.
  await ownerSends("setTier", [2]);
  try {
    await recentre();
    await passCooldown();
    const request = await overLimitRequest(500, 2_000n);
    await referenceAtPool();
    const before = await read();
    const preview = (await (
      await fetch(`${api}/signatures/${request.id}/fit`, { headers: await asOwner() })
    ).json()) as {
      fit: FitPlan | null;
      reason: string | null;
    };
    assert.ok(preview.fit, preview.reason ?? "");
    const { fit } = preview;
    assert.equal(fit.view.violation, null);
    assert.ok(fit.view.swap <= fit.view.swapMax, JSON.stringify(fit.view));
    assert.ok(fit.view.shift <= fit.view.shiftMax);
    assert.ok(fit.to.tickLower > before.range.tickLower, "the same direction as the plan");
    assert.equal(fit.to.tickUpper - fit.to.tickLower, before.range.tickUpper - before.range.tickLower, "same width");
    // Taking it answers for the owner and spends the agent wallet's gas: not without the owner's session (DES-861).
    const unsent = await agentNonce();
    const someone = privateKeyToAccount(generatePrivateKey());
    for (const [who, headers, status] of [
      ["no session", {}, 401],
      ["someone else's session for the vault", { [OWNER_SESSION_HEADER]: await sessionFor(vault, someone) }, 403],
    ] as const) {
      for (const action of ["fit", "reject"]) {
        const res = await fetch(`${api}/signatures/${request.id}/${action}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ to: fit.to }),
        });
        assert.equal(res.status, status, `${action}, ${who}`);
      }
    }
    assert.equal(await agentNonce(), unsent, "nothing sent without the owner's session");
    assert.equal(executor.signatureRequest(request.id)?.status, "pending", "still the owner's to answer");
    // A range the owner did not see is refused.
    const wrong = await fetch(`${api}/signatures/${request.id}/fit`, {
      method: "POST",
      headers: await asOwner(),
      body: JSON.stringify({ to: { tickLower: fit.to.tickLower + 10, tickUpper: fit.to.tickUpper + 10 } }),
    });
    assert.equal(wrong.status, 409);
    const taken = await fetch(`${api}/signatures/${request.id}/fit`, {
      method: "POST",
      headers: await asOwner(),
      body: JSON.stringify({ to: fit.to }),
    });
    assert.equal(taken.status, 200);
    const sent = (await taken.json()) as SignatureRequestRecord;
    assert.equal(sent.status, "sent");
    assert.equal(sent.via, "alone");
    const receipt = await client.waitForTransactionReceipt({ hash: sent.txHash as Hex });
    assert.equal(receipt.status, "success");
    assert.equal(receipt.from.toLowerCase(), agent.toLowerCase());
    const [moved] = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: "Rebalanced" });
    assert.equal(moved?.args.mover, 0, "mover = Agent: no signature");
    const [recorded] = parseEventLogs({ abi: HOOK_EVENTS, logs: receipt.logs, eventName: "VaultRangeRecorded" });
    assert.equal(recorded?.args.approved, false, "the hook checked it as the agent's own move");
    assert.deepEqual((await read()).range, fit.to);
    await until("the shrunk move is confirmed", () => executor.signatureRequest(request.id)?.status === "confirmed");
    say(
      `shrink to fit ${request.id}: plan ${request.move?.to.tickLower}..${request.move?.to.tickUpper}, fit ${fit.to.tickLower}..${fit.to.tickUpper} (swap ${fit.view.swap.toFixed(2)} ≤ ${fit.view.swapMax.toFixed(2)}), tx ${sent.txHash}, mover Agent, hook approved=false`,
    );
  } finally {
    await ownerSends("setTier", [1]);
  }
});

test("a shrunk move gets the agent's reference checks: with the pool pushed off the reference, none is shown or sent", async () => {
  await ownerSends("setTier", [2]);
  try {
    await recentre();
    await passCooldown();
    const request = await overLimitRequest(500, 2_000n);
    const reference = await referenceAtPool();
    const preview = await fitOf(request.id);
    assert.equal(preview.status, 200);
    const shown = preview.body.fit;
    assert.ok(shown, preview.body.reason ?? "");

    // Someone swaps the pool 5% over the reference while the card is open. The request still stands (the vault did
    // not move), but the agent would not move alone at that price, so neither does the shrunk move.
    const pool = await poolDriver();
    await pool.stepTowards(reference * 1.05);
    const pushed = (await pool.read()).referencePrice;
    assert.ok(pushed / reference - 1 > 0.04, `the pool is at ${pushed}, the reference ${reference}`);
    const nonce = await agentNonce();
    const range = (await read()).range;
    const refused = [await fitOf(request.id), await fitOf(request.id, shown.to)];
    for (const answer of refused) {
      assert.equal(answer.status, 409, JSON.stringify(answer.body));
      assert.match(answer.body.error ?? "", /% from the reference .*possible manipulation, so the agent holds/);
    }
    // With no reference at all, the same.
    truth = null;
    const blind = await fitOf(request.id, shown.to);
    assert.equal(blind.status, 409);
    assert.match(blind.body.error ?? "", /no reference price/);
    assert.equal(executor.signatureRequest(request.id)?.status, "pending", "the owner can still sign or reject it");
    assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
    assert.deepEqual((await read()).range, range, "the vault did not move");
    say(
      `reference check ${request.id}: pool pushed ${((pushed / reference - 1) * 100).toFixed(2)}% over the reference ${reference.toFixed(2)} -> fit refused: ${refused[0]?.body.error}; with no reference: ${blind.body.error}`,
    );

    // The price comes back to the reference: the shrunk move is shown again.
    await pool.stepTowards(reference);
    await referenceAtPool();
    const again = await fitOf(request.id);
    assert.equal(again.status, 200);
    assert.ok(again.body.fit, again.body.reason ?? "");
    assert.equal(
      (await fetch(`${api}/signatures/${request.id}/reject`, { method: "POST", headers: await asOwner() })).status,
      200,
    );
  } finally {
    await ownerSends("setTier", [1]);
  }
});

test("the owner's own range: within the tier the agent sends it at once; a new width comes to the owner to sign", async () => {
  await ownerSends("setTier", [2]);
  const firstWidth = (await read()).range.tickUpper - (await read()).range.tickLower;
  try {
    await recentre();
    await passCooldown();
    await referenceAtPool();
    const v = await read();
    const spacing = v.pool.tickSpacing;
    const width = v.range.tickUpper - v.range.tickLower;
    const plan = async (to?: { tickLower: number; tickUpper: number }) => {
      const ticks = to ? `&tickLower=${to.tickLower}&tickUpper=${to.tickUpper}` : "";
      const res = await fetch(`${api}/moves/plan?chain=${CHAIN}&vault=${vault}${ticks}`, { headers: await asOwner() });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as OwnerMovePlan;
    };
    const move = async (to: { tickLower: number; tickUpper: number }, headers: Record<string, string>) =>
      fetch(`${api}/moves`, { method: "POST", headers, body: JSON.stringify({ chain: CHAIN, vault, to }) });

    // The card starts from the range the vault has now.
    const now = await plan();
    assert.deepEqual(now.to, v.range);
    assert.equal(now.same, true);
    assert.equal(now.alone, false);
    // The card turns the owner's prices into this vault's ticks with its own pool, not the web's deploy record.
    const tokens = await poolTokens(v);
    assert.deepEqual(now.pool, {
      baseIsToken0: tokens.quote === "token1",
      baseDecimals: tokens.quote === "token1" ? tokens.token0.decimals : tokens.token1.decimals,
      quoteDecimals: tokens.quote === "token1" ? tokens.token1.decimals : tokens.token0.decimals,
      tickSpacing: spacing,
    });
    assert.equal((await move(v.range, await asOwner())).status, 409, "nothing to move");

    // One tick spacing up, same width: within Tier 2, so the agent sends it alone, at once.
    const up = { tickLower: v.range.tickLower + spacing, tickUpper: v.range.tickUpper + spacing };
    const within = await plan(up);
    assert.equal(within.alone, true, within.reason ?? "");
    assert.equal(within.violation, "0x");
    assert.equal(within.view.violation, null);
    assert.equal(within.fit, null);
    const unsent = await agentNonce();
    assert.equal((await move(up, {})).status, 401, "not without the owner's session");
    const someone = privateKeyToAccount(generatePrivateKey());
    assert.equal((await move(up, { [OWNER_SESSION_HEADER]: await sessionFor(vault, someone) })).status, 403);
    assert.equal(await agentNonce(), unsent, "nothing sent without the owner's session");
    const sentRes = await move(up, await asOwner());
    assert.equal(sentRes.status, 200);
    const sent = (await sentRes.json()) as OwnerMoveResult;
    assert.equal(sent.via, "alone");
    const execution = (sent as { execution: ExecutionRecord }).execution;
    assert.equal(execution.status, "sent");
    assert.match(execution.meetingId, /^owner_/);
    const receipt = await client.waitForTransactionReceipt({ hash: execution.txHash as Hex });
    assert.equal(receipt.status, "success");
    assert.equal(receipt.from.toLowerCase(), agent.toLowerCase());
    const [alone] = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: "Rebalanced" });
    assert.equal(alone?.args.mover, 0, "mover = Agent: within the tier, no signature");
    assert.deepEqual((await read()).range, up);
    await until("the owner's move is confirmed", () =>
      executor
        .executions({ chain: CHAIN, vault })
        .some((e) => e.meetingId === execution.meetingId && e.status === "confirmed"),
    );

    // A wider range keeps the centre: the agents never change the width, so it comes to the owner to sign. Nothing
    // smaller fits (the centre does not move).
    await passCooldown();
    await referenceAtPool();
    const wider = { tickLower: up.tickLower - spacing, tickUpper: up.tickUpper + spacing };
    const over = await plan(wider);
    assert.equal(over.alone, false);
    assert.equal(over.view.violation?.error, "WidthChanged");
    assert.match(over.reason ?? "", new RegExp(`must stay ${width}; the agents keep the owner's width`));
    assert.equal(over.fit, null);
    assert.match(over.fitReason ?? "", /does not move the range far enough/);
    const asked = await move(wider, await asOwner());
    assert.equal(asked.status, 200);
    const requested = (await asked.json()) as OwnerMoveResult;
    assert.equal(requested.via, "signature");
    const request = (requested as { request: SignatureRequestRecord }).request;
    assert.equal(request.status, "pending");
    assert.equal(request.meetingId, null);
    assert.deepEqual(request.move?.to, wider);
    assert.equal(request.move?.overLimit, true);
    assert.equal(request.reasons[0], "You picked this range, and the agents may not move there alone");
    assert.equal(request.revert?.error, "WidthChanged");
    assert.equal(await agentNonce(), unsent + 1, "only the move within the tier left the agent wallet");
    const typed = request.move?.typedData;
    assert.ok(typed);
    const signed = await fetch(`${api}/signatures/${request.id}`, {
      method: "POST",
      body: JSON.stringify({ signature: await signApproval(typed) }),
    });
    assert.equal(signed.status, 200);
    const answered = (await signed.json()) as SignatureRequestRecord;
    const signedReceipt = await client.waitForTransactionReceipt({ hash: answered.txHash as Hex });
    assert.equal(signedReceipt.status, "success");
    const [approved] = parseEventLogs({ abi: VAULT_ABI, logs: signedReceipt.logs, eventName: "Rebalanced" });
    assert.equal(approved?.args.mover, 2, "mover = Signature");
    const after = await read();
    assert.deepEqual(after.range, wider);
    assert.equal(after.range.tickUpper - after.range.tickLower, width + 2 * spacing, "the owner's new width");
    say(
      `owner's range: ${v.range.tickLower}..${v.range.tickUpper} -> ${up.tickLower}..${up.tickUpper} alone (tx ${execution.txHash}, mover Agent) -> ${wider.tickLower}..${wider.tickUpper} signed (tx ${answered.txHash}, mover Signature; plan said: ${over.reason})`,
    );
  } finally {
    // The tests after this one expect the vault's first width.
    await recentre(firstWidth);
    await ownerSends("setTier", [1]);
  }
});

/** The owner's "Adjust the range" over the tier: POST /moves, answered with a signature request. */
async function ownerAsks(to: { tickLower: number; tickUpper: number }): Promise<SignatureRequestRecord> {
  const res = await fetch(`${api}/moves`, {
    method: "POST",
    headers: await asOwner(),
    body: JSON.stringify({ chain: CHAIN, vault, to }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = (await res.json()) as OwnerMoveResult;
  assert.equal(answer.via, "signature");
  return (answer as { request: SignatureRequestRecord }).request;
}

/** The vault's pending requests the owner made outside a meeting. */
const ownerPending = () =>
  executor.signatureRequests({ chain: CHAIN, vault }).filter((r) => r.meetingId === null && r.status === "pending");

/** Rejects whatever the owner left pending, so the next test starts with no card. */
async function clearOwnerPending(): Promise<void> {
  for (const r of ownerPending()) await executor.rejectSignature(r.id);
}

/** A width the agents may not pick alone, `extra` tick spacings wider on each side of the vault's range now. */
async function widerBy(extra: number): Promise<{ tickLower: number; tickUpper: number }> {
  const v = await read();
  const s = v.pool.tickSpacing;
  return { tickLower: v.range.tickLower - extra * s, tickUpper: v.range.tickUpper + extra * s };
}

test("the owner asks for the same range twice (the wallet closed, a second tab): the same request comes back", async () => {
  try {
    const wider = await widerBy(1);
    const first = await ownerAsks(wider);
    const again = await ownerAsks(wider);
    assert.equal(again.id, first.id, "one request for one range");
    assert.equal(again.status, "pending");
    assert.deepEqual(
      ownerPending().map((r) => r.id),
      [first.id],
      "one card for the owner",
    );
    // The approval still holds: the owner can sign the request that came back.
    assert.equal(again.move?.nonce, (await read()).nonce.toString());
  } finally {
    await clearOwnerPending();
  }
});

test("the owner picks another range while a request waits: the old one is superseded, only the new one takes a signature", async () => {
  try {
    const first = await ownerAsks(await widerBy(1));
    const typed = first.move?.typedData;
    assert.ok(typed);
    const oldSignature = await signApproval(typed);
    const second = await ownerAsks(await widerBy(2));
    assert.notEqual(second.id, first.id);
    assert.equal(executor.signatureRequest(first.id)?.status, "superseded");
    assert.match(executor.signatureRequest(first.id)?.detail ?? "", /you picked another range since/);
    assert.deepEqual(
      ownerPending().map((r) => r.id),
      [second.id],
      "one card for the owner",
    );
    const unsent = await agentNonce();
    await assert.rejects(executor.submitSignature(first.id, oldSignature), /the request is superseded/);
    await assert.rejects(executor.fitPreview(first.id), /the request is superseded/);
    await assert.rejects(executor.sendFit(first.id, await widerBy(1)), /the request is superseded/);
    await assert.rejects(executor.rejectSignature(first.id), /the request is superseded/);
    assert.equal(await agentNonce(), unsent, "the old approval sent nothing");
    say(
      `owner picked again: ${first.id} superseded (${executor.signatureRequest(first.id)?.detail}), ${second.id} waits`,
    );
  } finally {
    await clearOwnerPending();
  }
});

test("the same range once the chain's clock has used half the owner's time: a fresh request replaces the old one", async () => {
  try {
    const wider = await widerBy(1);
    const first = await ownerAsks(wider);
    // The vault checks the deadline against block time: a chain ahead of this server's clock has used the time.
    await rpc("evm_increaseTime", [8 * 60]);
    await rpc("evm_mine", []);
    const again = await ownerAsks(wider);
    assert.notEqual(again.id, first.id, "not the old approval with under half its time left on chain");
    assert.equal(executor.signatureRequest(first.id)?.status, "superseded");
    assert.match(executor.signatureRequest(first.id)?.detail ?? "", /a fresh request for this range replaced it/);
    assert.deepEqual(
      ownerPending().map((r) => r.id),
      [again.id],
      "one card for the owner",
    );
    // The fresh one counts its time from the chain's clock: the same range again gets it back.
    assert.equal((await ownerAsks(wider)).id, again.id);
  } finally {
    await clearOwnerPending();
  }
});

test("a signature on its way when the owner picks another range is not pushed aside: one of the two stands, one move at most", async () => {
  const firstWidth = (await read()).range.tickUpper - (await read()).range.tickLower;
  try {
    const first = await ownerAsks(await widerBy(1));
    const typed = first.move?.typedData;
    assert.ok(typed);
    const signature = await signApproval(typed);
    const unsent = await agentNonce();
    // No block until mined by hand: the signed move is sent but not in a block while the owner picks again.
    await rpc("evm_setAutomine", [false]);
    let signed: { status: number; body: { status?: string; error?: string } };
    let second: SignatureRequestRecord;
    try {
      [signed, second] = await Promise.all([
        fetch(`${api}/signatures/${first.id}`, { method: "POST", body: JSON.stringify({ signature }) }).then(
          async (res) => ({ status: res.status, body: (await res.json()) as { status?: string; error?: string } }),
        ),
        widerBy(2).then(ownerAsks),
      ]);
    } finally {
      await rpc("evm_mine", []);
      await rpc("evm_setAutomine", [true]);
    }
    if (signed.status === 200) {
      // The signature was sent first: it stands (not marked superseded under its transaction), and the new request
      // the vault's move then outdates is superseded once the move confirms.
      assert.equal(signed.body.status, "sent");
      await until("the signed move is confirmed", () => executor.signatureRequest(first.id)?.status === "confirmed");
      await until("the new request is outdated", () => executor.signatureRequest(second.id)?.status === "superseded");
      assert.equal(await agentNonce(), unsent + 1, "one move");
    } else {
      // The new pick came first: the old approval is refused and nothing was sent.
      assert.equal(signed.status, 409, JSON.stringify(signed.body));
      assert.match(signed.body.error ?? "", /the request is superseded/);
      assert.equal(executor.signatureRequest(first.id)?.status, "superseded");
      assert.equal(executor.signatureRequest(second.id)?.status, "pending");
      assert.equal(await agentNonce(), unsent, "nothing sent");
    }
    say(
      `signature vs a new pick: answer ${signed.status} ${signed.body.status ?? signed.body.error}; old ${executor.signatureRequest(first.id)?.status}, new ${executor.signatureRequest(second.id)?.status}`,
    );
  } finally {
    await clearOwnerPending();
    await recentre(firstWidth);
  }
});

test("a request within the tier came for another reason (no fresh reference): it is only signed or rejected, never shrunk", async () => {
  await recentre();
  await passCooldown();
  const v = await read();
  const intent = moveIntent(v, 20, 100n); // a 1% swap a tenth of a width over: within Tier 1
  const { requestId } = await executor.requestSignature({
    kind: "move",
    meetingId: `anvil-${++meeting}`,
    chain: CHAIN,
    vault,
    to: intent.to,
    toTier: null,
    swap: intent.swap,
    reasons: ["There is no reference price for this pool"],
    revert: null,
  });
  assert.equal(executor.signatureRequest(requestId)?.move?.overLimit, false, "the move is within Tier 1");
  assert.equal(executor.signatureRequest(requestId)?.move?.view?.violation, null);
  await referenceAtPool();
  const nonce = await agentNonce();
  for (const answer of [await fitOf(requestId), await fitOf(requestId, intent.to)]) {
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.match(answer.body.error ?? "", /within Tier 1; it came to you for another reason \(There is no reference/);
  }
  assert.equal(executor.signatureRequest(requestId)?.status, "pending");
  assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
  assert.equal(
    (await fetch(`${api}/signatures/${requestId}/reject`, { method: "POST", headers: await asOwner() })).status,
    200,
  );
  say(`within the tier ${requestId}: Shrink to fit refused; sign or reject only`);
});

test("a shrunk move stands only for the vault as the request found it: once the owner moves it on, the request is superseded", async () => {
  await ownerSends("setTier", [2]);
  try {
    await recentre();
    await passCooldown();
    const request = await overLimitRequest(500, 2_000n);
    await referenceAtPool();
    const preview = await fitOf(request.id);
    assert.equal(preview.status, 200);
    assert.ok(preview.body.fit, preview.body.reason ?? "");
    await ownerSends("invalidateNonce");
    const nonce = await agentNonce();
    const shown = await fitOf(request.id);
    assert.equal(shown.status, 409);
    assert.match(shown.body.error ?? "", /no longer holds/);
    assert.equal(executor.signatureRequest(request.id)?.status, "superseded");
    const taken = await fitOf(request.id, preview.body.fit.to);
    assert.equal(taken.status, 409);
    assert.match(taken.body.error ?? "", /the request is superseded/);
    assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
    say(`superseded ${request.id}: the owner moved the vault on, Shrink to fit refused`);
  } finally {
    await ownerSends("setTier", [1]);
  }
});

test("answers that land while a shrink is checked stand: the preview leaves them as they are, and a deadline passed meanwhile stops the send", {
  timeout: 180_000,
}, async () => {
  // An executor whose next eth_call can be held (a preview waiting on a slow chain) and whose clock the test moves.
  // Not a block-number read: viem shares one in flight with every caller, so holding it would hold the answer the
  // test lets through meanwhile too.
  let hold: Promise<void> | null = null;
  let release: (() => void) | null = null;
  let onEstimate: (() => void) | null = null;
  let clock = Date.now();
  const gated = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (hold && method === "eth_call") {
        const held = hold;
        hold = null;
        await held;
      }
      if (method === "eth_estimateGas") onEstimate?.();
      return client.request({ method, params } as never);
    },
  });
  const ex = new Executor({
    wallets,
    chains: { [CHAIN]: { ...link()[CHAIN], transport: gated } },
    reference: { read: () => truth },
    now: () => clock,
    log: () => {},
  });
  /** Starts a preview and holds one of its vault reads until the test lets it go. */
  const heldPreview = async (id: string) => {
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const preview = ex.fitPreview(id);
    preview.catch(() => {});
    await until("the preview reads the chain", () => hold === null);
    return { preview };
  };
  const letGo = () => {
    release?.();
    release = null;
  };
  await ownerSends("setTier", [2]);
  try {
    await recentre();
    await passCooldown();
    await referenceAtPool();

    // The owner rejects while the preview reads: the request stays rejected and no fit is shown for it.
    const first = await overLimitRequest(500, 2_000n, ex);
    const a = await heldPreview(first.id);
    await ex.rejectSignature(first.id);
    letGo();
    await assert.rejects(a.preview, /the request is rejected/);
    assert.equal(ex.signatureRequest(first.id)?.status, "rejected");

    // The owner's signed move lands while the preview reads: the vault's nonce moved, but the request was answered,
    // so it is not marked superseded.
    const second = await overLimitRequest(500, 2_000n, ex);
    assert.ok(second.move);
    const signature = await signApproval(second.move.typedData);
    const b = await heldPreview(second.id);
    const sent = await ex.submitSignature(second.id, signature);
    assert.equal(sent.status, "sent");
    letGo();
    await assert.rejects(b.preview, /the request is (sent|confirmed)/);
    await until("the signed move is confirmed", () => ex.signatureRequest(second.id)?.status === "confirmed");

    // The request's deadline passes while the shrunk move is checked and its gas estimated: nothing is sent.
    await recentre();
    await passCooldown();
    await referenceAtPool();
    const third = await overLimitRequest(500, 2_000n, ex);
    const shown = await ex.fitPreview(third.id);
    assert.ok(shown.fit, shown.reason ?? "");
    const nonce = await agentNonce();
    const range = (await read()).range;
    onEstimate = () => {
      clock = Date.parse(third.deadline) + 1000;
    };
    await assert.rejects(ex.sendFit(third.id, shown.fit.to), /the request is expired/);
    onEstimate = null;
    assert.equal(ex.signatureRequest(third.id)?.status, "expired");
    assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
    assert.deepEqual((await read()).range, range, "the vault did not move");
    say(
      `answers during a shrink: rejected ${first.id} and signed ${second.id} stand through a held preview; ${third.id} expired during its checks and was not sent`,
    );
  } finally {
    hold = null;
    letGo();
    onEstimate = null;
    await ownerSends("setTier", [1]);
  }
});

test("a signed move passes the hook as approved", async () => {
  await recentre();
  await passCooldown();
  const request = await overLimitRequest(150, 2_000n);
  const typed = request.move?.typedData;
  assert.ok(typed);
  const sent = await executor.submitSignature(request.id, await signApproval(typed));
  assert.equal(sent.via, "signature");
  const receipt = await client.waitForTransactionReceipt({ hash: sent.txHash as Hex });
  const [recorded] = parseEventLogs({ abi: HOOK_EVENTS, logs: receipt.logs, eventName: "VaultRangeRecorded" });
  assert.equal(recorded?.args.approved, true);
  assert.equal(recorded?.args.moved, true);
  say(`signed ${request.id}: tx ${sent.txHash}, hook VaultRangeRecorded approved=true`);
});

test("past the limit only the owner's own signature or transaction counts: not a stranger's, the agent's, or the no-signature routes", async () => {
  await recentre();
  await passCooldown();
  const request = await overLimitRequest(150, 2_000n);
  const typed = request.move?.typedData;
  assert.ok(typed && request.move);
  const nonce = await agentNonce();
  const range = (await read()).range;
  const stranger = privateKeyToAccount(generatePrivateKey());
  const post = async (path: string, body: unknown) =>
    fetch(`${api}/signatures/${request.id}${path}`, {
      method: "POST",
      headers: path ? await asOwner() : {},
      body: JSON.stringify(body),
    });

  // The exact typed data, validly signed, by anyone but the owner: refused, nothing sent.
  for (const [who, by] of [
    ["a stranger", stranger],
    ["the agent wallet", wallets.signer(owner.address)],
  ] as const) {
    const answer = await post("", { signature: await signApproval(typed, by) });
    assert.equal(answer.status, 409, who);
    assert.match(((await answer.json()) as { error: string }).error, /not the vault owner's/, who);
  }
  // "Do it · no signature" takes only the move that fits the tier, never the plan past it.
  const plan = await post("/fit", {
    to: { tickLower: request.move.to.tickLower, tickUpper: request.move.to.tickUpper },
  });
  assert.equal(plan.status, 409);
  assert.equal(executor.signatureRequest(request.id)?.status, "pending", "the request still waits for the owner");
  assert.equal(await agentNonce(), nonce, "nothing left the agent wallet");
  assert.deepEqual((await read()).range, range, "the vault did not move");
  assert.equal((await post("/reject", {})).status, 200);

  // A tier raise is the owner's own setTier (DES-828 builds it, /scorer/raise): a stranger's call of it reverts, and
  // the scorer's check of a reported transaction (/scorer/owner-tier) refuses it.
  const from = (await read()).tier;
  const scorerChain = new ViemScorerChain({
    account: stranger,
    chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC), factory, base: "currency0" } },
  });
  const raise = await scorerChain.raiseTransaction(CHAIN, vault, (from + 1) as 1);
  assert.equal(raise.from, owner.address, "the raise is the owner's transaction");
  await rpc("anvil_setBalance", [stranger.address, `0x${parseEther("1").toString(16)}`]);
  const strangers = createWalletClient({ account: stranger, chain: anvilChain, transport: http(RPC) });
  const hash = await strangers.sendTransaction({ to: raise.to, data: raise.data, gas: 200_000n });
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, "reverted", "setTier is the owner's only");
  await assert.rejects(scorerChain.ownerTierTx(CHAIN, vault, hash), /reverted/);
  assert.equal((await read()).tier, from);
  say(
    `owner only: ${request.id} refused a stranger's and the agent's signature and the plan through the no-signature route; a stranger's setTier reverted (tx ${hash}) and the scorer refused it`,
  );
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

test("a deadline that passes while the agent wallet signs stops the send: the last check comes after signing", async () => {
  await passCooldown();
  // The same agent wallets, whose signing takes long enough for the move's reference to expire meanwhile.
  let clock = Date.now();
  let duringSign: (() => void) | null = null;
  class SlowSigning extends AgentWallets {
    override signer(owner: Hex): LocalAccount {
      const account = super.signer(owner);
      const signTransaction = (async (...args: Parameters<LocalAccount["signTransaction"]>) => {
        duringSign?.();
        return account.signTransaction(...args);
      }) as LocalAccount["signTransaction"];
      return { ...account, signTransaction };
    }
  }
  const ex = new Executor({ wallets: new SlowSigning(mnemonic), chains: link(), now: () => clock, log: () => {} });
  const v = await read();
  const intent = moveIntent(v, 20, 300n);
  const move = await simulator().prepare(intent);
  const notAfter = new Date(clock + 60_000).toISOString();
  let signed = 0;
  duringSign = () => {
    signed++;
    clock += 120_000;
  };
  const nonce = await agentNonce();
  const result = await ex.execute(decisionFor(intent), move, { notAfter });
  if (result.status === "accepted") {
    // A regression sent the move: wait (bounded) until the executor sees it land, so this test fails instead of
    // leaving the executor waiting for a receipt from a chain the run has stopped.
    for (let i = 0; i < 60 && ex.executions().some((e) => e.status === "sent"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  assert.equal(signed, 1, "the transaction was signed");
  assert.equal(result.status === "refused" && result.reason, "expired", JSON.stringify(result));
  assert.match(
    result.status === "refused" ? result.detail : "",
    /the reference price expired at .*, before the move was sent/,
  );
  assert.equal(await agentNonce(), nonce, "nothing was sent");
  assert.deepEqual((await read()).range, v.range);
  say("expired while signing: the move's reference ran out during signing, and the signed move was not sent");
});

test("the agent wallet registers itself as the agent's ERC-8004 identity, once, when its owner asks", async () => {
  // The web asks with the owner's session for the vault: signed once, checked against the vault's owner on chain.
  const register = (session?: string) =>
    fetch(`${api}/agents/${owner.address}/identity`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(session ? { [OWNER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ chain: CHAIN }),
    });
  const before = await agentNonce();
  const someone = privateKeyToAccount(generatePrivateKey());
  assert.equal((await register()).status, 401);
  assert.equal((await register(await sessionFor(vault, someone))).status, 403, "someone else's session for the vault");
  assert.equal((await register(await sessionFor(owner.address))).status, 403, "an address the factory did not make");
  assert.equal(await agentNonce(), before, "nothing sent without the owner's session");
  const res = await register(await sessionFor(vault));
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

test("a sent move the chain reverts is reported once: why, its fee, and the range the vault kept", async () => {
  await ownerSends("setTier", [1]);
  await passCooldown();
  const before = await read();
  const intent = await nextMove(20);
  const decision = decisionFor(intent);
  const prepared = await simulator().prepare(intent);
  const reports: RevertedMove[] = [];
  const stop = executor.watchReverted((m) => reports.push(m));
  let lowered: Hex = "0x";
  // The move passes every check and waits in the pool; the owner drops the vault to Tier 0 with a higher tip, so that
  // lands first in the same block and the move reverts on chain.
  await rpc("evm_setAutomine", [false]);
  try {
    const sent = await executor.execute(decision, prepared, { notAfter: null });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    lowered = await ownerWallet().sendTransaction({
      to: vault,
      data: encodeFunctionData({ abi: OWNER_ABI, functionName: "setTier", args: [0] }),
      maxPriorityFeePerGas: parseGwei("50"),
      maxFeePerGas: parseGwei("100"),
    } as never);
  } finally {
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
  }
  try {
    assert.equal((await client.waitForTransactionReceipt({ hash: lowered })).status, "success", "the owner's setTier");
    await until("the reverted move is reported", () => reports.length > 0);
    const [m] = reports;
    assert.ok(m);
    const receipt = await client.getTransactionReceipt({ hash: m.txHash });
    assert.equal(receipt.status, "reverted");
    assert.equal(
      receipt.blockNumber,
      (await client.getTransactionReceipt({ hash: lowered })).blockNumber,
      "same block",
    );
    assert.equal(m.meetingId, decision.meetingId);
    assert.equal(m.chain, CHAIN);
    assert.equal(m.vault.toLowerCase(), vault.toLowerCase());
    assert.equal(m.via, "alone");
    assert.deepEqual(m.from, before.range);
    assert.deepEqual(m.to, intent.to);
    assert.equal(m.blockNumber, receipt.blockNumber.toString());
    assert.equal(m.fee, (receipt.gasUsed * receipt.effectiveGasPrice).toString());
    assert.ok(BigInt(m.fee) > 0n);
    // At Tier 0 every move needs the owner's signature: the re-run on the state after the block says so.
    assert.equal(m.revert?.error, "SignatureRequired", JSON.stringify(m.revert));
    assert.match(m.revert?.reason ?? "", /every move needs the owner's signature/);
    assert.deepEqual((await read()).range, before.range, "nothing moved");
    const record = executor.executions().find((r) => r.meetingId === decision.meetingId);
    assert.equal(record?.status, "reverted");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(reports.length, 1, "reported once");
    say(`reverted move ${m.txHash}: ${m.revert?.origin}: ${m.revert?.reason} (fee ${m.fee} wei)`);
  } finally {
    stop();
    await ownerSends("setTier", [1]);
  }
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
