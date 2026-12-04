/**
 * The scorer against the real contracts on a local anvil chain (DES-828): FamiliarVault, its factory and the v4 pool
 * deployed by the same forge scripts as the testnets, the ERC-8004 registries (DeployERC8004), the executor moving the
 * vault from the owner's agent wallet, the collector reading the pool's swaps from the chain, and the scorer key the
 * factory gives every vault.
 *
 * One vault goes through the whole ladder: four of five moves beat holding and the score raises Tier 1 to Tier 2 (the
 * ceiling); five more stay at the ceiling; one move more than 1% worse than holding drops it to Tier 1; the owner lowers
 * it in chat to Tier 0 and raises it with their own `setTier`. After every change the vault's tier and source match the
 * scorer's record and the HCS log's `by`. A hold is recorded and never scored; every scored move is three ERC-8004
 * feedback entries on the agent wallet's identity.
 *
 *   pnpm --filter @familiar/server test:anvil      (needs anvil and forge on PATH)
 *
 * Keys and the mnemonic are generated for this run; the deployer key reaches forge through its environment only. The
 * run has its own port and chain id (3133700000 + port); its deploy records and broadcast files are removed afterwards.
 *
 * The base token (tETH) is currency0 unless SCORER_E2E_BASE says currency1; anvil-base1.e2e.ts runs this file that
 * way, the order of the Hedera demo pool, where the pool price is quote per base turned around. The run makes the
 * pool's two tokens itself so the order is the one asked for: CreatePool's own tokens sit at CREATE2 addresses fixed by
 * the compiled bytecode, so a build would only ever see one order.
 *
 * Prices are driven by the owner's wallet through the pool's swap router (the replayer's PoolDriver). Each move's
 * outcome comes from where the price goes after it, in reference ticks (up = the base token is worth more):
 *
 * - win up: the price ran above the range (the vault holds quote); the move goes one width up and buys base with 8% of
 *   the vault; the price goes on up 1.5%. Held kept only quote, so the bought base is the difference.
 * - win down: the mirror image (sells base, the price goes on down).
 * - flat: as win up, but the price stays: the move only paid its swap.
 * - loss: at Tier 2, the price ran 11% above the range; the move goes two widths up and buys base with 20% of the vault;
 *   the price falls 8% (still above the old range, so held keeps its quote).
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { after, before, test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  encodeOwnerSession,
  type Hex,
  type MeetingRecord,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  ownerSessionTypedData,
  type ReferencePrice,
  type TickRange,
  type TierChange,
} from "@familiar/shared";
import {
  type Abi,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getContractAddress,
  http,
  keccak256,
  type PublicClient,
  parseAbi,
  parseEther,
  parseEventLogs,
  toHex,
} from "viem";
import { english, generateMnemonic, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type ChatTurn, ChatTurns } from "../agents/chat-turns.ts";
import { Council } from "../agents/council.ts";
import { demoModel } from "../agents/fake.ts";
import { decisionRef, liveCouncil, MOVE_GAS } from "../agents/live.ts";
import type { MoveIntent } from "../agents/ports.ts";
import { NOW, trendMove } from "../agents/scenarios.ts";
import { chainSimulator } from "../agents/simulate.ts";
import { ChainCollector } from "../collector/collector.ts";
import { logClient } from "../collector/index.ts";
import { poolSwapFilter, RpcLogSource } from "../collector/logs.ts";
import { MeetingQueue } from "../collector/queue.ts";
import { WakeLoop } from "../collector/watcher.ts";
import { IDENTITY_ABI, REPUTATION_ABI, type Registries } from "../erc8004/registries.ts";
import { ReputationWriter } from "../erc8004/reputation.ts";
import { Executor } from "../executor/executor.ts";
import { readVault, type VaultSnapshot } from "../executor/vault.ts";
import { AgentWallets } from "../executor/wallets.ts";
import { HcsLog } from "../hcs/log.ts";
import { MemoryTopic } from "../hcs/memory.ts";
import { MirrorTopicReader } from "../hcs/mirror.ts";
import { createHttpServer } from "../http.ts";
import { PoolDriver } from "../replayer/driver.ts";
import type { BaseCurrency } from "../replayer/pool-math.ts";
import { type PoolKey, swapEvent } from "../replayer/v4.ts";
import { SCORER_VAULT_ABI, ViemScorerChain } from "./chain.ts";
import { uncollectedFees } from "./fees.ts";
import { executorExecutions, executorIdentity } from "./index.ts";
import { type DecisionRecord, Scorer, type TierChangeRecord } from "./scorer.ts";

const run = promisify(execFile);
const CONTRACTS = fileURLToPath(new URL("../../../contracts/", import.meta.url));
const SCRIPTS = ["DeployV4", "DeployFamiliar", "CreatePool", "CreateVault", "DeployERC8004"];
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
const RECORD = `${CONTRACTS}deployments/${CHAIN_ID}.json`;
const ERC8004_RECORD = `${CONTRACTS}deployments/${CHAIN_ID}-erc8004.json`;
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN = "unichain-sepolia" as const; // the services' label for this chain; the chain id is this run's own
const anvilChain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
/** Unichain's scoring time: 8 minutes (four pool hours of the 30x replay). */
const HORIZON_S = 8 * 60;
const TOPIC = "0.0.11718992";
const PAYER = "0.0.11716147";
const SOURCE = ["owner", "score", "owner-request"] as const;
/** Which pool currency the base token is this run (see the header). */
const WANT_BASE = (process.env.SCORER_E2E_BASE ?? "currency0") as BaseCurrency;
if (WANT_BASE !== "currency0" && WANT_BASE !== "currency1") {
  throw new Error(`SCORER_E2E_BASE is currency0 or currency1, not ${WANT_BASE}`);
}
/** node:test's `test`; the currency1 run adds its order to every name, so a failure says which order it was. */
const test = (name: string, fn: () => Promise<void>) =>
  nodeTest(WANT_BASE === "currency0" ? name : `${name} [base currency1]`, fn);

const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const scorerAccount = privateKeyToAccount(generatePrivateKey());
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
let poolId: Hex;
let factory: Hex;
let base: BaseCurrency;
let registries: Registries;
let agentId: string;
let executor: Executor;
let driver: PoolDriver;
let collector: ChainCollector;
let scorer: Scorer;
let reader: MirrorTopicReader;
let hcsLog: HcsLog;
let template: MeetingRecord;
let poolKey: PoolKey;
/** The replay price the council checks against. Unset until the council scene: the scorer only needs the swaps. */
let replayPrice: ReferencePrice | null = null;
/** The owner's `setTier(1)` from before the scorer looked at the vault: replayed later, it must log nothing. */
let firstOwnerTx: Hex;
let http_: Server;
let api = "";
const notices: string[] = [];
/** The chain's clock (ms): the latest block's time. The collector and the scorer both read it as "now". */
let clock = 0;

const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never) as Promise<unknown>;
const ownerWallet = () => createWalletClient({ account: owner, chain: anvilChain, transport: http(RPC) });
const read = () => readVault(client, CHAIN, vault);

async function sync(): Promise<void> {
  clock = Number((await client.getBlock({ blockTag: "latest" })).timestamp) * 1000;
}

async function travel(seconds: number): Promise<void> {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine", []);
  await sync();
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

/**
 * Makes the pool's test tokens (CreatePool's MockERC20, its names) so that the base is `want`, and records them for
 * CreatePool, which keeps tokens already recorded. currency0 is the lower address; the owner's next two contract
 * addresses are known before sending, so the base goes to whichever puts it on the side asked for.
 */
async function deployTokens(want: BaseCurrency): Promise<void> {
  const artifact = JSON.parse(readFileSync(`${CONTRACTS}out/MockERC20.sol/MockERC20.json`, "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  const nonce = BigInt(await client.getTransactionCount({ address: owner.address }));
  const first = getContractAddress({ from: owner.address, nonce });
  const second = getContractAddress({ from: owner.address, nonce: nonce + 1n });
  const baseFirst = BigInt(first) < BigInt(second) === (want === "currency0");
  const baseSpec = ["Familiar Test ETH", "tETH", 18] as const;
  const quoteSpec = ["Familiar Test USD", "tUSD", 18] as const;
  const made: Hex[] = [];
  for (const args of baseFirst ? [baseSpec, quoteSpec] : [quoteSpec, baseSpec]) {
    const hash = await ownerWallet().deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args });
    const { contractAddress, status } = await client.waitForTransactionReceipt({ hash });
    assert.ok(status === "success" && contractAddress, `${args[1]} deployed`);
    made.push(contractAddress);
  }
  const [baseToken, quoteToken] = baseFirst ? made : made.toReversed();
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as Record<string, unknown>;
  writeFileSync(RECORD, `${JSON.stringify({ ...record, baseToken, quoteToken }, null, 2)}\n`);
}

async function ownerSetTier(tier: number): Promise<Hex> {
  const hash = await ownerWallet().sendTransaction({
    to: vault,
    data: encodeFunctionData({ abi: SCORER_VAULT_ABI, functionName: "setTier", args: [tier] }),
  } as never);
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
  return hash;
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ---------------------------------------------------------------------------------------------- reference ticks

/** Reference ticks: up = the base token is worth more (pool ticks, or their negation when the base is currency1). */
const sign = () => (base === "currency0" ? 1 : -1);
function refRange(r: TickRange): { lo: number; hi: number } {
  return sign() === 1 ? { lo: r.tickLower, hi: r.tickUpper } : { lo: -r.tickUpper, hi: -r.tickLower };
}
function poolRange(lo: number, hi: number): TickRange {
  return sign() === 1 ? { tickLower: lo, tickUpper: hi } : { tickLower: -hi, tickUpper: -lo };
}
async function refTick(): Promise<number> {
  return sign() * (await driver.read()).tick;
}
/** Swaps the pool to a reference tick in `steps` swaps (both tokens have 18 decimals: price = 1.0001^tick). */
async function driveTo(target: number, steps = 3): Promise<void> {
  const start = await refTick();
  for (let i = 1; i <= steps; i++) {
    const tick = start + ((target - start) * i) / steps;
    await driver.stepTowards(1.0001 ** tick);
  }
}

/** Trades `trips` round trips of ±`ticks` around a reference tick and ends there: volume without a price change. */
async function wash(level: number, trips: number, ticks = 30): Promise<void> {
  for (let i = 0; i < trips; i++) {
    await driveTo(level + ticks, 1);
    await driveTo(level - ticks, 1);
  }
  await driveTo(level, 1);
}

/** A move to `to` with a swap of `bps` of the vault's value. */
function moveIntent(v: VaultSnapshot, to: TickRange, bps: bigint, zeroForOne: boolean): MoveIntent {
  const price = Number(v.pool.sqrtPriceX96) ** 2 / 2 ** 192;
  const value1 = Number(v.holdings.amount0) * price + Number(v.holdings.amount1);
  const amountIn = zeroForOne ? (value1 * Number(bps)) / 10_000 / price : (value1 * Number(bps)) / 10_000;
  return {
    chain: CHAIN,
    vault,
    from: agent,
    to,
    swap: { zeroForOne, amountIn: BigInt(Math.floor(amountIn)).toString(), amountUsd: 0 },
  };
}

// ------------------------------------------------------------------------------------------------------ meetings

let meetings = 0;
/** A council meeting's record (the trend scenario's numbers and statements) for this vault, moving `from` to `to`. */
function meetingFor(from: TickRange, to: TickRange | null): MeetingRecord {
  const m = structuredClone(template);
  const id = `anvil-score-${++meetings}`;
  const snapshotHash = keccak256(toHex(id));
  Object.assign(m, { id, chain: CHAIN, vault, poolId, snapshotHash });
  m.decision = {
    ...m.decision,
    meetingId: id,
    chain: CHAIN,
    vault,
    poolId,
    snapshotHash,
    from,
    to,
    decidedAt: new Date(clock).toISOString(),
  };
  if (!to) {
    m.decision = { ...m.decision, action: "hold", route: "none", candidate: "hold" };
    m.kit = { ...m.kit, choice: "hold" };
    m.nyx = { ...m.nyx, verdict: "pass" };
  }
  return m;
}

const simulator = () => chainSimulator({ clients: { [CHAIN]: client }, encodeMove: (i) => executor.encodeMove(i) });

type Round = "win-up" | "win-down" | "flat-up" | "loss-up";

/** One decision, executed by the agent wallet and scored after the scoring time on the prices that followed. */
async function round(kind: Round): Promise<DecisionRecord> {
  const start = await read();
  await travel(start.limit.cooldown + 1);
  const r = refRange(start.range);
  const width = r.hi - r.lo;
  const up = kind !== "win-down";
  // Before the decision the price runs past the range in the move's direction.
  const gap = kind === "loss-up" ? 1100 : 300;
  await driveTo(up ? r.hi + gap : r.lo - gap);
  const v = await read();
  const shift = (up ? 1 : -1) * (kind === "loss-up" ? 2 : 1) * width;
  const to = poolRange(r.lo + shift, r.hi + shift);
  // Up buys base with quote, down sells base. zeroForOne sells currency0.
  const zeroForOne = up ? base === "currency1" : base === "currency0";
  const intent = moveIntent(v, to, kind === "loss-up" ? 2_000n : 800n, zeroForOne);
  const meeting = meetingFor(v.range, to);
  const { ref } = await hcsLog.logDecision(meeting);
  await scorer.observe(meeting, ref);
  const handed = await executor.execute(meeting.decision, await simulator().prepare(intent), { notAfter: null });
  assert.equal(handed.status, "accepted", JSON.stringify(handed));
  const id = meeting.decision.meetingId;
  await until(
    `${id} is confirmed`,
    () => executor.executions().find((e) => e.meetingId === id)?.status === "confirmed",
  );
  // The scorer's reading of the fees the move collected: before + fees + the swap = after, to rounding.
  const receipt = await client.getTransactionReceipt({
    hash: executor.executions().find((e) => e.meetingId === id)?.txHash as Hex,
  });
  const fees = await uncollectedFees(client, v.pool.manager, poolId, vault, v.range, receipt.blockNumber - 1n);
  const [swap] = parseEventLogs({ abi: [swapEvent], logs: receipt.logs, eventName: "Swap" }).filter(
    (l) => l.args.id.toLowerCase() === poolId.toLowerCase(),
  );
  assert.ok(swap, "the move swapped");
  const moved = await readVault(client, CHAIN, vault, receipt.blockNumber);
  const was = await readVault(client, CHAIN, vault, receipt.blockNumber - 1n);
  const off0 = moved.holdings.amount0 - (was.holdings.amount0 + fees.amount0 + swap.args.amount0);
  const off1 = moved.holdings.amount1 - (was.holdings.amount1 + fees.amount1 + swap.args.amount1);
  assert.ok(
    off0 >= -10n && off0 <= 10n && off1 >= -10n && off1 <= 10n,
    `fees read ${fees.amount0}/${fees.amount1}, off ${off0}/${off1}`,
  );
  await travel(5);
  await scorer.tick();
  const pending = recordOf(id);
  assert.equal(pending.status, "pending", `${id}: ${pending.detail}`);
  // The prices the score is measured on.
  const now = await refTick();
  if (kind === "win-up") await driveTo(now + 150);
  if (kind === "win-down") await driveTo(now - 150);
  if (kind === "loss-up") await driveTo(now - 800);
  await travel(HORIZON_S + 30);
  await collector.poll();
  await scorer.tick();
  const scored = recordOf(id);
  assert.equal(scored.status, "scored", `${id}: ${scored.detail}`);
  // Scored on the price the pool ended at (a tick is 0.01%).
  const end = 1.0001 ** (await refTick());
  assert.ok(
    Math.abs((scored.numbers?.endPrice ?? 0) / end - 1) < 2e-4,
    `end price ${scored.numbers?.endPrice} vs pool ${end}`,
  );
  return scored;
}

function recordOf(meetingId: string): DecisionRecord {
  const record = scorer.vault(CHAIN, vault).decisions.find((d) => d.meetingId === meetingId);
  assert.ok(record, `no record for ${meetingId}`);
  return record;
}

async function tierEntries(): Promise<TierChange[]> {
  await reader.poll();
  return reader.vault(CHAIN, vault).tierChanges.map((e) => e.entry.change);
}

/** The vault's tier and source on chain match the scorer's latest change and the HCS log's latest entry. */
async function sameEverywhere(expected: { tier: number; source: (typeof SOURCE)[number]; by: TierChange["by"] }) {
  const [tier, source] = await Promise.all([
    client.readContract({ address: vault, abi: SCORER_VAULT_ABI, functionName: "tier" }),
    client.readContract({ address: vault, abi: SCORER_VAULT_ABI, functionName: "tierSource" }),
  ]);
  const view = scorer.vault(CHAIN, vault);
  const latest = view.changes[0] as TierChangeRecord;
  const logged = (await tierEntries()).at(-1);
  assert.equal(Number(tier), expected.tier, "the vault's tier");
  assert.equal(SOURCE[Number(source)], expected.source, "the vault's tier source");
  assert.equal(view.tier, expected.tier, "the scorer's tier");
  assert.equal(latest.to, expected.tier);
  assert.equal(latest.by, expected.by);
  assert.equal(latest.hcsError, null);
  assert.equal(logged?.to, expected.tier, "the HCS log's last tier change");
  assert.equal(logged?.by, expected.by);
  assert.equal(logged?.at, latest.at);
  say(
    `  tier ${Number(tier)} (vault source ${SOURCE[Number(source)]}), scorer: ${latest.from} -> ${latest.to} by ${latest.by}, HCS ${latest.hcsRef}: "${latest.reason}"`,
  );
}

// --------------------------------------------------------------------------------------------------------- setup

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
  // Unichain Sepolia has the SAFE singleton factory (DeployERC8004 uses it); a bare anvil does not.
  await rpc("anvil_setCode", [SAFE_FACTORY, SAFE_FACTORY_CODE]);
  for (const address of [owner.address, scorerAccount.address, agent]) {
    await rpc("anvil_setBalance", [address, `0x${parseEther("1000").toString(16)}`]);
  }
  rmSync(RECORD, { force: true });
  rmSync(ERC8004_RECORD, { force: true });
  await forge("DeployV4");
  // The factory gives every vault this run's scorer key.
  await forge("DeployFamiliar", { SCORER_ADDRESS: scorerAccount.address });
  await deployTokens(WANT_BASE);
  // INIT_TICK is the reference tick (tETH at about 2,500 tUSD); CreatePool turns it for a currency1 base.
  await forge("CreatePool", { INIT_TICK: "78240" });
  // The agent is the owner's derived agent wallet; the owner may let the score raise it up to Tier 2.
  await forge("CreateVault", { AGENT_ADDRESS: agent, TIER_CEILING: "2" });
  await forge("DeployERC8004");
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as {
    demoVault: Hex;
    factory: Hex;
    poolId: Hex;
    poolManager: Hex;
    swapRouter: Hex;
    modifyLiquidityRouter: Hex;
    baseToken: Hex;
    quoteToken: Hex;
    hook: Hex;
    scorer: Hex;
  };
  vault = record.demoVault;
  factory = record.factory;
  poolId = record.poolId;
  assert.equal(record.scorer, scorerAccount.address, "the factory's scorer is this run's scorer key");
  const deployed = JSON.parse(readFileSync(ERC8004_RECORD, "utf8")) as Registries;
  registries = { identity: deployed.identity, reputation: deployed.reputation };
  firstOwnerTx = await ownerSetTier(1);

  const baseIsToken0 = BigInt(record.baseToken) < BigInt(record.quoteToken);
  base = baseIsToken0 ? "currency0" : "currency1";
  assert.equal(base, WANT_BASE, "the pool's base is the currency this run asked for");
  const [currency0, currency1] = baseIsToken0
    ? [record.baseToken, record.quoteToken]
    : [record.quoteToken, record.baseToken];
  // The owner drives the price: MockERC20 mints to anyone.
  for (const token of [currency0, currency1]) {
    const hash = await ownerWallet().writeContract({
      address: token,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [owner.address, 10n ** 30n],
    });
    await client.waitForTransactionReceipt({ hash });
  }
  poolKey = { currency0, currency1, fee: 3000, tickSpacing: 10, hooks: record.hook };
  driver = new PoolDriver({
    pool: {
      chain: CHAIN,
      key: poolKey,
      decimals0: 18,
      decimals1: 18,
      base,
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
  await sync();

  // The collector reads the pool's swaps from the chain, as on Unichain (RPC logs), on the chain's clock.
  collector = new ChainCollector({
    chain: CHAIN,
    poolManager: record.poolManager,
    source: new RpcLogSource({
      // viem caches the block number for 4 s; the real collector's 15 s read slack covers that, but this test jumps
      // the chain's clock ahead of the wall clock, so the head is read fresh each time.
      client: { ...logClient(client as never), getBlockNumber: () => client.getBlockNumber({ cacheTime: 0 }) },
      filters: [poolSwapFilter(record.poolManager, [poolId])],
      lookbackBlocks: 10_000,
      maxRange: 10_000,
      label: "anvil",
    }),
    client,
    vaults: [vault],
    reference: { read: () => replayPrice },
    timeScale: 1,
    lookbackMs: 24 * 3600_000,
    now: () => clock,
    log: () => {},
  });
  await collector.start([{ poolId, decimals0: 18, decimals1: 18, base }]);

  const link = { chain: anvilChain, transport: http(RPC), factory, identityRegistry: registries.identity };
  executor = new Executor({ wallets, chains: { [CHAIN]: link }, log: () => {} });
  agentId = (await executor.registerIdentity(CHAIN, owner.address)).agentId as string;
  assert.ok(agentId !== null && agentId !== undefined, "the agent wallet registered an identity");

  const topic = new MemoryTopic({ payer: PAYER });
  hcsLog = new HcsLog({ topicId: TOPIC, submitter: topic, log: () => {} });
  reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.test/",
    topicId: TOPIC,
    payer: PAYER,
    fetch: topic.fetch,
  });
  const chain = new ViemScorerChain({
    account: scorerAccount,
    chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC), factory, base } },
  });
  // A second executor that never registered anything: the scorer's identity lookup finds the id from the registry.
  const lookup = new Executor({ wallets, chains: { [CHAIN]: link }, log: () => {} });
  scorer = new Scorer({
    chain,
    history: { swapPath: (_chain, pool, from, to, afterBlock) => collector.swapPath(pool, from, to, afterBlock) },
    executions: executorExecutions(executor),
    horizonMs: { [CHAIN]: HORIZON_S * 1000 },
    log: hcsLog,
    reputation: new ReputationWriter({
      scorer: scorerAccount,
      chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC), registries } },
      log: () => {},
    }),
    identity: executorIdentity(lookup, async (c, v) => (await chain.tiers(c, v)).owner),
    notify: async (_c, _v, text) => {
      notices.push(text);
    },
    now: () => clock,
    logLine: () => {},
  });
  http_ = createHttpServer({ scorer });
  await new Promise<void>((resolve) => http_.listen(0, "127.0.0.1", resolve));
  api = `http://127.0.0.1:${(http_.address() as AddressInfo).port}`;

  const council = trendMove();
  template = await new Council({ ports: council.world.ports(), model: demoModel(), now: () => NOW }).meet(
    council.request,
  );
  assert.equal(template.decision.action, "move");
  assert.equal(template.nyx.verdict, "pass");
  say(
    `vault ${vault} (base ${base}), scorer ${scorerAccount.address}, agent wallet ${agent} = ERC-8004 agent ${agentId}`,
  );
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
  rmSync(ERC8004_RECORD, { force: true });
  for (const script of SCRIPTS) {
    for (const dir of ["broadcast", "cache"]) {
      rmSync(`${CONTRACTS}${dir}/${script}.s.sol/${CHAIN_ID}`, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------- tests

const scoredMoves: DecisionRecord[] = [];

test("a hold is recorded and never scored", async () => {
  const v = await read();
  const meeting = meetingFor(v.range, null);
  const { ref } = await hcsLog.logDecision(meeting);
  const record = await scorer.observe(meeting, ref);
  assert.equal(record.status, "hold");
  await travel(HORIZON_S + 30);
  await collector.poll();
  await scorer.tick();
  const after = recordOf(meeting.decision.meetingId);
  assert.equal(after.status, "hold");
  assert.equal(after.vsHold, null);
  assert.equal(after.scoredAt, null);
  assert.deepEqual(after.agents, []);
  say(`hold ${after.meetingId}: recorded (${after.hcsRef}), not scored`);
});

test("4 of 5 moves beating holding raise Tier 1 to Tier 2 (the ceiling); the vault, the scorer and HCS agree", async () => {
  assert.equal((await read()).tier, 1);
  const plan: Round[] = ["win-up", "win-down", "flat-up", "win-down", "win-up"];
  for (const [i, kind] of plan.entries()) {
    const r = await round(kind);
    scoredMoves.push(r);
    say(
      `move ${i + 1} (${kind}): vs hold ${(Number(r.vsHold) * 100).toFixed(3)}%, Kit ${r.agents.find((a) => a.agent === "kit")?.value.toFixed(6)}, tier ${(await read()).tier}`,
    );
    if (kind === "flat-up") assert.ok(Number(r.vsHold) <= 0 && Number(r.vsHold) > -0.01, "flat: the swap's cost only");
    else assert.ok(Number(r.vsHold) > 0, `${kind} beats holding`);
    if (i < plan.length - 1) assert.equal((await read()).tier, 1, "no step before five scored moves");
  }
  const raised = scoredMoves.at(-1);
  assert.equal(raised?.tierChange?.from, 1);
  assert.equal(raised?.tierChange?.to, 2);
  await sameEverywhere({ tier: 2, source: "score", by: "scorer" });
  assert.match(notices.at(-1) ?? "", /4 of the last 5 scored moves beat holding.*Tier 1 -> Tier 2/);
});

test("at the ceiling, more moves beating holding do not raise the tier", async () => {
  const before = scorer.vault(CHAIN, vault).changes.length;
  for (const kind of ["win-down", "win-up", "win-down", "win-up", "win-down"] as Round[]) {
    const r = await round(kind);
    scoredMoves.push(r);
    assert.ok(Number(r.vsHold) > 0, `${kind} beats holding`);
  }
  const view = scorer.vault(CHAIN, vault);
  assert.equal(view.tier, 2);
  assert.equal(view.changes.length, before, "no tier change at the ceiling");
  assert.equal(view.progress.scored, 5);
  assert.equal(view.progress.winsOfLast5, 5);
  assert.equal((await read()).tier, 2);
  say(`ceiling: 5 of 5 more moves beat holding, still Tier 2 (ceiling ${view.ceiling})`);
});

test("one move more than 1% worse than holding drops Tier 2 to Tier 1 at once and tells the owner", async () => {
  const r = await round("loss-up");
  scoredMoves.push(r);
  say(`loss: vs hold ${(Number(r.vsHold) * 100).toFixed(3)}%`);
  assert.ok(Number(r.vsHold) < -0.01, "more than 1% worse than holding");
  assert.equal(r.tierChange?.from, 2);
  assert.equal(r.tierChange?.to, 1);
  await sameEverywhere({ tier: 1, source: "score", by: "scorer" });
  assert.match(
    notices.at(-1) ?? "",
    /worse than holding, more than 1%, so the tier dropped one step: Tier 2 -> Tier 1/,
  );
});

test("the owner lowers the tier in chat (the scorer key sends it, the words stay out of the log)", async () => {
  const words = "lower it to zero please, I am travelling";
  await scorer.lowerTier(CHAIN, vault, 0, words);
  await sameEverywhere({ tier: 0, source: "owner-request", by: "owner" });
  assert.ok(!JSON.stringify(await tierEntries()).includes("travelling"), "the chat text never reaches the log");
});

test("the owner raises the tier with their own signed setTier; an old owner transaction replayed logs nothing", async () => {
  const raise = (await (await fetch(`${api}/scorer/raise?chain=${CHAIN}&vault=${vault}&tier=2`)).json()) as {
    to: Hex;
    data: Hex;
    from: Hex;
  };
  assert.equal(raise.from, owner.address);
  const hash = await ownerWallet().sendTransaction({ to: raise.to, data: raise.data } as never);
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, "success");
  const post = (txHash: Hex) =>
    fetch(`${api}/scorer/owner-tier`, { method: "POST", body: JSON.stringify({ chain: CHAIN, vault, txHash }) });
  const answer = await post(hash);
  assert.equal(answer.status, 200);
  const { change } = (await answer.json()) as { change: TierChangeRecord };
  assert.equal(change.kind, "owner-signature");
  assert.equal(change.txHash, hash);
  await sameEverywhere({ tier: 2, source: "owner", by: "owner" });

  const count = (await tierEntries()).length;
  const replay = await post(firstOwnerTx);
  assert.equal(replay.status, 409);
  assert.match(((await replay.json()) as { error: string }).error, /not newer/);
  assert.equal((await tierEntries()).length, count, "the replay wrote nothing");
  say(`replayed owner transaction ${firstOwnerTx}: refused (409), nothing logged`);

  const entries = await tierEntries();
  assert.deepEqual(
    entries.map((c) => [c.by, c.from, c.to]),
    [
      ["scorer", 1, 2],
      ["scorer", 2, 1],
      ["owner", 1, 0],
      ["owner", 0, 2],
    ],
  );
});

test("every scored move is three ERC-8004 entries on the agent wallet's one identity, told apart by agent", async () => {
  assert.equal(scoredMoves.length, 11);
  const last = await client.readContract({
    address: registries.reputation,
    abi: REPUTATION_ABI,
    functionName: "getLastIndex",
    args: [BigInt(agentId), scorerAccount.address],
  });
  assert.equal(last, BigInt(11 * 3));
  const loss = scoredMoves.at(-1) as DecisionRecord;
  for (const result of loss.agents) {
    assert.equal(result.feedbackError, null, `${result.agent}: ${result.feedbackError}`);
    const [value, decimals, tag1, tag2] = await client.readContract({
      address: registries.reputation,
      abi: REPUTATION_ABI,
      functionName: "readFeedback",
      args: [BigInt(agentId), scorerAccount.address, BigInt(result.feedback?.feedbackIndex ?? "0")],
    });
    assert.equal(value, BigInt(Math.round(result.value * 1e6)));
    assert.equal(decimals, 6);
    assert.equal(tag1, { kit: "Kit", lumen: "Lumen", nyx: "Nyx" }[result.agent]);
    assert.equal(String(tag2).toLowerCase(), vault.toLowerCase());
  }
  const kit = loss.agents.find((a) => a.agent === "kit");
  assert.equal(kit?.value, loss.vsHold, "Kit's result is the vault's");
  // The scorer only looked the identity up: the agent wallet still holds the one it registered.
  const held = await client.readContract({
    address: registries.identity,
    abi: IDENTITY_ABI,
    functionName: "balanceOf",
    args: [agent],
  });
  assert.equal(held, 1n);
  say(
    `ERC-8004: ${last} entries on agent ${agentId} from the scorer; the loss: ${loss.agents
      .map((a) => `${a.agent} ${a.value.toFixed(6)} (#${a.feedback?.feedbackIndex})`)
      .join(", ")}`,
  );
});

test("a woken vault meets on the live council: Kit moves through the executor, logs to HCS, the scorer scores it with that ref; the chat lowers the tier", async () => {
  const lines: string[] = [];
  const live = liveCouncil({
    model: demoModel(),
    chains: { [CHAIN]: { chain: anvilChain, transport: http(RPC) } },
    pools: { [CHAIN]: { key: poolKey, base, decimals0: 18, decimals1: 18, poolId } },
    history: { hourly: (_chain, pool, hours, atBlock) => collector.hourly(pool, hours, atBlock) },
    reference: { read: () => replayPrice },
    executor,
    hcs: hcsLog,
    scorer,
    now: () => clock,
    log: (line) => lines.push(line),
  });
  // The collector's queue and wake check, as CollectorService runs them, with the council as the meeting.
  let wake: WakeLoop | null = null;
  const queue = new MeetingQueue({
    now: () => clock,
    log: (m) => lines.push(`[queue] ${m}`),
    run: async (job) => {
      wake?.meetingStarted(job);
      await live.run(job, () => collector.snapshot(job.poolId));
    },
  });
  wake = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => clock,
    log: (m) => lines.push(`[wake] ${m}`),
  });

  // The owner gives the agents Tier 3 with their own setTier: moves of up to half the vault without a signature.
  await ownerSetTier(3);
  const r = refRange((await read()).range);
  // The price leaves the range upwards and stays: a day later it has traded busily in a narrow band just above the
  // range, and the swings of the scenes above are out of the collector's day of history.
  const level = r.hi + 60;
  await driveTo(level);
  await travel(27 * 3600);
  for (let hour = 0; hour < 25; hour++) {
    await wash(level, 2);
    await travel(3600);
  }
  // The replay price follows the pool, as on Unichain.
  replayPrice = { source: "mainnet-replay", price: 1.0001 ** (await refTick()), at: new Date(clock).toISOString() };
  await collector.poll();
  await wake.tick();
  await queue.idle();

  const meeting = await live.meetings.latest(CHAIN, vault);
  assert.ok(meeting, `no meeting:\n${lines.join("\n")}`);
  const d = meeting.decision;
  const detail = () =>
    [
      `${d.action} ${d.candidate} ${d.route} ${meeting.outcome}`,
      ...d.blocks.map((g) => `${g.id}: ${g.reason}`),
      ...meeting.candidates.map(
        (c) =>
          `${c.id}: in range ${c.inRangeRatio.value.toFixed(3)}, fees ${c.expectedFees.value.toFixed(2)}, LVR ${c.expectedLvr.value.toFixed(2)}, cost ${c.moveCost.value.toFixed(2)}, swap ${c.swapAmount.value.toFixed(0)}, gain ${c.gainOverHold.value.toFixed(2)} / ${c.threshold.value.toFixed(2)}`,
      ),
      ...meeting.facts
        .filter((f) => /volatility|volume|hours of price/.test(f.label))
        .map((f) => `${f.label}: ${f.value}`),
      ...lines,
    ].join("\n");
  assert.equal(meeting.wake, "out-of-range");
  assert.equal(d.action, "move", detail());
  assert.equal(d.route, "execute", detail());
  assert.equal(meeting.outcome, "handed-over", detail());
  // Kit's HCS ref is the one the scorer holds, and the public copy there is this meeting's.
  const ref = decisionRef(meeting);
  assert.match(ref ?? "", new RegExp(`^${TOPIC.replaceAll(".", "\\.")}@\\d+`));
  assert.equal(recordOf(meeting.id).hcsRef, ref);
  await reader.poll();
  const logged = reader.vault(CHAIN, vault).decisions.find((e) => e.entry.id === meeting.id);
  assert.ok(logged, "the decision is on the topic");
  // A meeting record is chunked: the ref spans its first to last sequence number.
  const low = Math.min(...logged.sequenceNumbers);
  const high = Math.max(...logged.sequenceNumbers);
  assert.equal(low === high ? `${TOPIC}@${low}` : `${TOPIC}@${low}-${high}`, ref);
  assert.equal(logged.entry.record.decision.candidate, d.candidate);
  for (const line of lines.filter((l) => l.startsWith("[meeting]"))) say(line);

  await until(
    `${meeting.id} is confirmed`,
    () => executor.executions().find((e) => e.meetingId === meeting.id)?.status === "confirmed",
  );
  const sent = executor.executions().find((e) => e.meetingId === meeting.id);
  const receipt = await client.getTransactionReceipt({ hash: sent?.txHash as Hex });
  assert.ok(receipt.gasUsed <= BigInt(MOVE_GAS), `the move used ${receipt.gasUsed} gas, over the ${MOVE_GAS} priced`);
  const moved = await read();
  assert.deepEqual(moved.range, d.to, "the vault is on the range Kit chose");
  await travel(5);
  await scorer.tick();
  assert.equal(recordOf(meeting.id).status, "pending", recordOf(meeting.id).detail ?? "");
  // Trading goes on around the same level: the new range earns fees, the old one (out of range) would not have.
  await wash(level, 3);
  await travel(HORIZON_S + 30);
  await collector.poll();
  await scorer.tick();
  const scored = recordOf(meeting.id);
  assert.equal(scored.status, "scored", scored.detail ?? "");
  assert.equal(typeof scored.vsHold, "number");
  assert.deepEqual(
    scored.agents.map((a) => [a.agent, a.feedbackError]),
    [
      ["kit", null],
      ["lumen", null],
      ["nyx", null],
    ],
  );
  const entries = await client.readContract({
    address: registries.reputation,
    abi: REPUTATION_ABI,
    functionName: "getLastIndex",
    args: [BigInt(agentId), scorerAccount.address],
  });
  assert.equal(entries, BigInt(12 * 3));
  say(
    `council move ${meeting.id}: ${d.candidate} ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}, gas ${receipt.gasUsed}, ` +
      `scored ${((scored.vsHold ?? 0) * 100).toFixed(3)}% vs hold, HCS ${scored.hcsRef}, ERC-8004 ${entries} entries`,
  );

  // The owner's chat over HTTP (POST /chat, GET /chat/:id), as the council screen sends it.
  const turns = new ChatTurns({
    chat: live.chat,
    exclusive: live.exclusive,
    vault: live.vault,
    chains: live.chains,
    watches: (_chain, v) => collector.vaults().some((w) => w.toLowerCase() === v.toLowerCase()),
    snapshot: (_chain, pool) => collector.snapshot(pool),
    // A meeting is answered running, as one with Claude would be, and read back by its id.
    waitMs: 1,
    now: () => clock,
    log: (line) => lines.push(line),
  });
  const chatServer = createHttpServer({
    chat: {
      send: (input) => turns.send(input),
      turn: (id) => turns.turn(id),
      vaultOwner: (c, v) => executor.vaultOwner(c, v),
    },
    scorer,
  });
  await new Promise<void>((resolve) => chatServer.listen(0, "127.0.0.1", resolve));
  const chatApi = `http://127.0.0.1:${(chatServer.address() as AddressInfo).port}`;
  // The owner's session, signed once for the vault as the council screen does (DES-826); the route reads the vault's
  // owner from this chain's factory and vault.
  const signedSession = async (by = owner) => {
    const s = newOwnerSession(by.address, CHAIN, vault);
    return encodeOwnerSession({ ...s, signature: await by.signTypedData(ownerSessionTypedData(s)) });
  };
  const ownerSession = await signedSession();
  const postChat = async (body: Record<string, unknown>, session: string | null = ownerSession) => {
    const res = await fetch(`${chatApi}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(session ? { [OWNER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ chain: CHAIN, vault, ...body }),
    });
    return { status: res.status, turn: (await res.json()) as ChatTurn };
  };
  const turnDone = async (id: string): Promise<ChatTurn> => {
    let turn: ChatTurn | null = null;
    await until(
      `chat turn ${id} is answered`,
      async () => {
        turn = (await (await fetch(`${chatApi}/chat/${id}`)).json()) as ChatTurn;
        return turn.status !== "running";
      },
      60_000,
    );
    return turn as unknown as ChatTurn;
  };
  /** POST, then GET by the id when the answer was 202 (this test waits only 1 ms). */
  const answered = async (body: Record<string, unknown>) => {
    const posted = await postChat(body);
    assert.ok(posted.status === 200 || posted.status === 202, `${posted.status} ${JSON.stringify(posted.turn)}`);
    if (posted.status === 200) return { via: "200", turn: posted.turn };
    return { via: "202, GET", turn: await turnDone(posted.turn.id) };
  };
  try {
    // Only the vault's owner chats: no session is 401, a session signed by another account 403 (its signer is not the
    // vault's on-chain owner), and neither reaches the council.
    assert.equal((await postChat({ text: "Why did you move?" }, null)).status, 401);
    const stranger = await signedSession(privateKeyToAccount(generatePrivateKey()));
    assert.equal((await postChat({ text: "Why did you move?" }, stranger)).status, 403);

    // A question: Kit answers from the last meeting.
    const asked = await answered({ text: "Why did you move?" });
    assert.equal(asked.turn.status, "done", asked.turn.error ?? "");
    assert.equal(asked.turn.kind, "question");
    assert.ok(asked.turn.reply?.text);
    say(`POST /chat "Why did you move?" -> ${asked.via} question: ${asked.turn.reply?.text}`);

    // "Move now." opens a meeting in the vault's turn: answered running (202), read back done, scored and logged.
    const ordered = await postChat({ text: "Move now." });
    assert.equal(ordered.status, 202);
    assert.equal(ordered.turn.kind, "action");
    const busy = await postChat({ text: "Why?" });
    assert.equal(busy.status, 409, "one chat per vault at a time");
    assert.equal((busy.turn as unknown as { turn: string }).turn, ordered.turn.id);
    const met = await turnDone(ordered.turn.id);
    assert.equal(met.status, "done", met.error ?? "");
    const opened = await live.meetings.latest(CHAIN, vault);
    assert.ok(opened && met.meeting && opened.id === met.meeting.id, "the turn names the meeting it opened");
    assert.equal(opened.wake, "user-request");
    assert.equal(recordOf(opened.id).hcsRef, met.meeting.hcsRef, "the scorer holds it with Kit's HCS ref");
    await reader.poll();
    // A move goes to the topic in full, a hold as its one-message summary.
    const onTopic = reader.vault(CHAIN, vault);
    assert.ok(
      [...onTopic.decisions, ...onTopic.holds].some((e) => e.entry.id === opened.id),
      "the chat's meeting is on the topic",
    );
    assert.ok(!JSON.stringify(onTopic).includes("Move now"), "the owner's words never reach the log");
    say(
      `POST /chat "Move now." -> 202 ${met.id}; GET /chat/:id -> ${met.meeting.action} ${met.meeting.candidate}, ` +
        `${met.meeting.outcome}, HCS ${met.meeting.hcsRef}: ${met.reply?.text}`,
    );

    // The tier sheet's lower: the council's lower_tier, then the scorer's lowerTierForOwner, at once.
    const before = (await read()).tier;
    assert.ok(before > 0);
    const lowered = await answered({ lowerTo: 0 });
    assert.equal(lowered.turn.status, "done", lowered.turn.error ?? "");
    assert.equal(lowered.turn.kind, "lower-tier");
    assert.deepEqual(lowered.turn.tier, { from: before, to: 0 });
    assert.match(lowered.turn.reply?.text ?? "", new RegExp(`Lowered from Tier ${before} to Tier 0`));
    await sameEverywhere({ tier: 0, source: "owner-request", by: "owner" });
    assert.ok(!JSON.stringify(await tierEntries()).includes("Lower my tier"), "the chat text never reaches the log");
    say(`POST /chat {"lowerTo":0} -> ${lowered.via} Tier ${before} -> 0 by owner: ${lowered.turn.reply?.text}`);

    // A raise is the owner's own setTier: the turn names it, and the card gets the transaction from the scorer.
    const raised = await answered({ text: "Raise my tier to 2." });
    assert.equal(raised.turn.status, "done", raised.turn.error ?? "");
    assert.deepEqual(raised.turn.raise, { from: 0, to: 2 });
    const tx = (await (
      await fetch(`${chatApi}/scorer/raise?${new URLSearchParams({ chain: CHAIN, vault, tier: "2" })}`)
    ).json()) as { to: Hex };
    assert.equal(tx.to.toLowerCase(), vault.toLowerCase());
    assert.equal((await read()).tier, 0, "nothing changes until the owner sends it");
    say(
      `POST /chat "Raise my tier to 2." -> ${raised.via} raise 0 -> 2 (card: GET /scorer/raise): ${raised.turn.reply?.text}`,
    );
  } finally {
    await turns.idle();
    await new Promise<void>((resolve) => chatServer.close(() => resolve()));
  }
});
