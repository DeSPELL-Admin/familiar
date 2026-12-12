/**
 * The agent server. SOL_AGENT_PROGRAM=chain runs it on the vault program on chain (sol/program, DES-961): the vaults
 * whose agent is this key, read and acted on over RPC. Otherwise the vault is the in-memory demo vault (`fake.ts`).
 * SOL_AGENT_DATA=coingecko runs it on real data: the token safety check on the devnet mints
 * (sol/data, DES-969), CoinGecko's reference price, the outside signals with a watch loop that wakes the council
 * (sol/data, DES-970), the scoring tools, paper hedge and scored results
 * (sol/data, DES-964/967), our devnet pool's price and mints for the vault and the test JitoSOL stake pool's ratio
 * (sol/devnet, DES-962/968). The Memo
 * log goes to Solana when an RPC and the agent key are configured, after checking the RPC is not mainnet.
 */

import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CoinGeckoClient,
  configFromEnv,
  FileSampleStore,
  loadScoringContext,
  ReadOnlySampleStore,
  SignalWatcher,
  samplesFileFor,
} from "@familiar/sol-data";
import { resolveCluster } from "@familiar/sol-devnet";
import { PROGRAM_ID } from "@familiar/sol-program";
import { createSolanaRpc } from "@solana/kit";
import { Agent } from "./app.ts";
import { chainProgram, enrolledVaults, FeeTotals, MAX_VAULTS } from "./chain.ts";
import { CoinGeckoData } from "./coingecko.ts";
import { hostOf, loadConfig } from "./config.ts";
import { ChainDeposits, type DepositReader } from "./deposits.ts";
import {
  devnetMints,
  devnetPoolRef,
  devnetProfiles,
  devnetStakePool,
  poolPriceReader,
  vaultAtPrice,
} from "./devnet.ts";
import { DEMO_VAULT, demoModel, demoResults, demoVault, FakeData, FakeProgram } from "./fake.ts";
import { GoalWatch } from "./goal-watch.ts";
import { createHttpServer } from "./http.ts";
import { MarketReplay, ReplayMarketData } from "./market-replay.ts";
import { ClaudeModel } from "./model.ts";
import { PairedProgram, PoolProfiles, pairName } from "./pairs.ts";
import { CoinGeckoPools, DemoPools, type PoolSource } from "./pools.ts";
import type { MarketData, StakePool, VaultProgram } from "./ports.ts";
import { systemClock } from "./ports.ts";
import { readSnapshot } from "./replay/snapshot.ts";
import { iso, ReplayWorld } from "./replay/world.ts";
import { ResultBook } from "./results.ts";
import { MeetingSchedule } from "./schedule.ts";
import { SCORING_CONTEXT_TTL_MS, ScoringContexts } from "./scoring.ts";
import { SIGNALS_FRESH_SEC, SignalWatch, WatcherSignals } from "./signals.ts";
import { agentSigner, assertNotMainnet, kitMemoWriter } from "./solana.ts";
import { StateFile, type StatePart } from "./state.ts";

const config = loadConfig();
const clock = systemClock;
const demo = new FakeData(clock);
const live = config.data === "coingecko";

let data: MarketData = demo;
// The mainnet replay of the demo vaults named in SOL_AGENT_REPLAY_VAULTS (DES-1042); none by default.
let marketReplay: MarketReplay | null = null;
let stakePool: StakePool = demo;
let pools: PoolSource = new DemoPools(clock);
let deposits: DepositReader | undefined;
let program: VaultProgram;
let vaultLine = "demo vault (in memory)";
let startVaults = [DEMO_VAULT];
let listVaults: (() => Promise<string[]>) | undefined;
// The outside signals per base token's CoinGecko id (DES-991).
const signalsByCoin = new Map<string, WatcherSignals>();
// The pools this agent runs vaults on, and the program that fills each vault's pair from them.
const profiles = new PoolProfiles(live ? devnetProfiles() : []);
let paired: PairedProgram | null = null;
// The meetings, for scoring past actions; filled once the agent exists.
let meetingsOf: (vault: string) => ReturnType<Agent["store"]["meetingsOf"]> = () => [];
// What the state file keeps besides the agent's own parts: the scores kept and the chain's fee totals.
const extraParts: Record<string, StatePart> = {};
let state: StateFile | null = null;

// Before anything reads or sends on the RPC: the agent never runs on mainnet.
if (config.solana) await assertNotMainnet(config.solana.http);

if (live) {
  const client = new CoinGeckoClient({ config: configFromEnv(process.env) });
  pools = new CoinGeckoPools(client, clock);
  if (config.program === "chain" && config.solana) {
    // The chain's vaults: mints, pool, fee, holdings and tiers come from the vault and pool accounts.
    // Each pool's USD token is its quote (our devnet test USDC): the adapter reads the other token as the base.
    const usdMints = [...new Set(profiles.list.map((p) => p.pool.quote.mint))];
    const fees = new FeeTotals(
      chainProgram({ rpc: config.solana.http, agent: config.solana.secret, usdMints, extras: pairName(profiles) }),
    );
    extraParts.fees = fees;
    const chain = new PairedProgram(fees, profiles);
    paired = chain;
    // The vault page's "since deposit": the owner's deposits and withdrawals, from the program's events.
    deposits = new ChainDeposits(createSolanaRpc(config.solana.http), PROGRAM_ID, clock);
    if (profiles.list.length === 0)
      throw new Error("SOL_AGENT_PROGRAM=chain needs sol/devnet's devnet deployment record (a devnet pool)");
    program = chain;
    startVaults = [];
    // Anyone can name this key as a vault's agent: only vaults on our pools are run, MAX_VAULTS at most.
    const skipped = new Set<string>();
    listVaults = enrolledVaults({
      list: () => chain.list(),
      poolOf: async (vault) => (await chain.read(vault, { view: true })).pool,
      pools: profiles.pools,
      onSkip: (vault, why) => {
        if (skipped.has(`${vault} ${why}`)) return;
        skipped.add(`${vault} ${why}`);
        console.warn(`[vaults] not running ${vault}: ${why}`);
      },
    });
    vaultLine = `on chain (${hostOf(config.solana.http)}): this key's vaults on our devnet pools (${profiles.list.map((p) => p.pair.id).join(", ")}), ${MAX_VAULTS} at most`;
  } else {
    const pool = profiles.byPool(devnetPoolRef()?.address ?? "")?.pool;
    // Without our devnet pool there are no devnet test tokens to check: every meeting would be blocked.
    if (!pool)
      throw new Error("SOL_AGENT_DATA=coingecko needs sol/devnet's devnet deployment record (the devnet pool)");
    // The demo holdings are scaled to the pool's price the first time it is read; reads take the live price after.
    // Nothing is read at start, so an RPC outage there does not stop the server.
    const vault = {
      ...demoVault(),
      pool: pool.address,
      feeBps: Math.round(pool.feeRate * 10_000),
      mints: devnetMints(pool),
    };
    vaultLine = `demo vault on the devnet pool's price (${pool.address.slice(0, 4)}…${pool.address.slice(-4)})`;
    const fake = new FakeProgram(clock, [vault], poolPriceReader({ pool }), vaultAtPrice);
    extraParts.program = fake;
    paired = new PairedProgram(fake, profiles);
    program = paired;
  }
  // Each vault's pool scores with its own mainnet pool (DES-991); our pool's fee and spacing price its own moves.
  const contexts = new ScoringContexts(
    (address) => {
      // Only a pool we know: another pool's candles and price would score the vault as the wrong coin.
      const profile = profiles.byPool(address);
      if (!profile) return Promise.reject(new Error(`no pool profile for ${address || "a vault not read yet"}`));
      return loadScoringContext(client, {
        pool: profile.scoringPool,
        ourFeeRate: profile.pool.feeRate,
        tickSpacing: profile.pool.tickSpacing,
      });
    },
    { ttlMs: SCORING_CONTEXT_TTL_MS },
  );
  // One watcher per base token: a vault wakes on its own coin's signals. The collector (sol/data `pnpm sample`) owns
  // each coin's file; the agent only reads it and judges with the newest sample.
  for (const profile of profiles.list) {
    const coinId = profile.pair.coinId;
    if (signalsByCoin.has(coinId)) continue;
    const file = samplesFileFor(coinId, config.samplesFile);
    signalsByCoin.set(
      coinId,
      new WatcherSignals({
        watcher: new SignalWatcher(client, new ReadOnlySampleStore(new FileSampleStore(file)), {
          pool: profile.scoringPool,
          coinId,
        }),
        clock,
        // A meeting reuses the loop's reading for two intervals, so it does not check (and use up a wake) between them.
        freshSec: Math.max(SIGNALS_FRESH_SEC, 2 * config.watchMinutes * 60),
      }),
    );
  }
  const results = new ResultBook({
    contexts,
    meetings: (v) => meetingsOf(v),
    clock,
    windowHours: config.scoreHours,
    poolOf: (v) => paired?.poolOf(v) ?? null,
  });
  extraParts.results = results;
  data = new CoinGeckoData({
    client,
    // The same devnet RPC as the pool and stake pool reads (SOLANA_DEVNET_RPC_URL when set).
    tokenSafety: { cluster: "devnet", rpcUrl: resolveCluster("devnet").rpcUrl },
    scoring: contexts,
    signals: (coinId) => signalsByCoin.get(coinId) ?? null,
    results,
    rest: demo,
  });
  if (config.replay) {
    // DES-1042: the named demo vaults' scoring reads a mainnet window, one hour per meeting; the rest stay on today's.
    const file = isAbsolute(config.replay.file)
      ? config.replay.file
      : fileURLToPath(new URL(`../${config.replay.file}`, import.meta.url));
    const world = new ReplayWorld(await readSnapshot(file));
    marketReplay = new MarketReplay({
      world,
      vaults: new Set(config.replay.vaults),
      ...(config.replay.fromSec === null ? {} : { fromSec: config.replay.fromSec }),
      meetingsOf: (v) => meetingsOf(v),
      poolParams: (address) => {
        const profile = profiles.byPool(address);
        return profile ? { ourFeeRate: profile.pool.feeRate, tickSpacing: profile.pool.tickSpacing } : null;
      },
    });
    data = new ReplayMarketData(data, marketReplay);
  }
  stakePool = devnetStakePool();
} else {
  // The SPEC's track record, so the demo screens have one; real data starts with none.
  demo.scoredQueue = demoResults(DEMO_VAULT, clock.now().slice(0, 10));
  program = new FakeProgram(clock, [demoVault()]);
  extraParts.program = program as FakeProgram;
}

const memoWriter = config.solana
  ? kitMemoWriter({ rpc: config.solana.http, signer: await agentSigner(config.solana.secret) })
  : null;

const agent = new Agent({
  pools,
  ...(deposits ? { deposits } : {}),
  data,
  stakePool,
  program,
  model: config.model === "claude" ? new ClaudeModel() : demoModel(),
  memoWriter,
  cluster: config.solana?.cluster ?? "devnet",
  clock,
  vaults: startVaults,
  ...(listVaults ? { listVaults } : {}),
  forceAction: config.forceAction,
  forceVault: config.forceVault,
  ...(marketReplay ? { marketReplay } : {}),
  onChange: () => state?.trySave(),
});
meetingsOf = (vault) => agent.store.meetingsOf(vault);

// Before the first meeting or request: the records a restart would otherwise lose (SOL_AGENT_STATE_DIR).
let stateLine = "memory only (no SOL_AGENT_STATE_DIR): a restart starts empty";
if (config.stateDir) {
  const cluster = config.solana?.cluster ?? "devnet";
  state = new StateFile({
    dir: config.stateDir,
    // The chain and the vault program: demo records never load into a chain agent, or the other way round.
    cluster: `${typeof cluster === "string" ? cluster : cluster.custom} ${config.program}`,
    parts: { ...agent.stateParts(), ...extraParts },
    now: () => clock.now(),
    log: (line) => console.warn(`[state] ${line}`),
  });
  const loaded = state.load();
  stateLine = loaded.loaded
    ? `${state.path}: ${loaded.meetings} meeting(s) read back, Memo hashes checked`
    : `${state.path}: ${loaded.rejected ? "rejected, starting empty" : "none yet, starting empty"}`;
  // Fee totals and other reads between meetings: written within a minute.
  setInterval(() => state?.trySave(), 60_000).unref();
}

// One watch loop per base token: a vault wakes on its own coin's signals. A vault not read yet (its pair unknown)
// waits for its first regular meeting; with one coin every vault is that coin's.
const watchLoops = [...signalsByCoin].map(([coinId, feed]) => {
  const vaults = () =>
    agent.vaults.filter(
      (v) => (paired?.pairOfVault(v)?.coinId ?? (signalsByCoin.size === 1 ? coinId : null)) === coinId,
    );
  const watch = new SignalWatch({
    feed,
    vaults,
    meet: (vault, wake) => agent.council.meet(vault, wake),
    everyMinutes: config.watchMinutes,
    log: (line) => console.log(`[watch ${coinId}] ${line}`),
  });
  return { vaults, watch };
});
const watches = watchLoops.map((l) => l.watch);

const schedule = new MeetingSchedule({
  everyMinutes: config.meetingEveryMinutes,
  vaults: () => agent.vaults,
  lastMeetingAt: (vault) => agent.store.lastMeeting(vault)?.endedAt ?? null,
  meet: (vault, wake) => agent.council.meet(vault, wake),
  now: () => clock.now(),
  log: (line) => console.log(`[schedule] ${line}`),
});

// The goal against just holding: a vault crossing 80% of its limit, or the limit, meets at once (checked each minute).
const goalWatch = new GoalWatch({
  vaults: () => agent.vaults,
  status: (vault) => agent.goalStatus(vault),
  meet: (vault, wake) => agent.council.meet(vault, wake),
  log: (line) => console.log(`[goal] ${line}`),
});

const server = createHttpServer({ agent, adminToken: config.adminToken });
server.listen(config.port, config.host, () => {
  // The pool cards' first read, once start-up checks have passed, so the first page load has numbers.
  void pools.refresh?.();
  console.log(`sol-agent on http://${config.host}:${config.port}`);
  console.log(`  council model: ${config.model}`);
  console.log(`  vault program: ${vaultLine}`);
  console.log(
    `  market data: ${
      live
        ? `CoinGecko and scoring (sol/data), stake pool on devnet; token safety on the devnet mints; results scored after ${config.scoreHours} h`
        : "demo"
    }`,
  );
  console.log(
    `  memo log: ${config.solana ? `on-chain (${hostOf(config.solana.http)})` : `off-chain, ${config.memoOff}`}`,
  );
  console.log(
    `  outside signals: ${
      watches.length > 0 && config.watchMinutes > 0
        ? `checked every ${config.watchMinutes} min per coin (${[...signalsByCoin.keys()].join(", ")}); history from ${config.samplesFile.replace(homedir(), "~")} and its per-coin siblings (read only)`
        : live
          ? "checked at each meeting (watch loop off)"
          : "demo"
    }`,
  );
  console.log(
    `  regular meetings: ${config.meetingEveryMinutes > 0 ? `every ${config.meetingEveryMinutes} min per vault` : "off"}`,
  );
  console.log("  goal: checked every minute; near the limit Nyx warns, at it every on-chain move waits for the owner");
  console.log(`  state: ${stateLine}`);
  console.log(`  writes: ${config.adminToken ? "on (SOL_AGENT_ADMIN_TOKEN)" : "off (no SOL_AGENT_ADMIN_TOKEN)"}`);
  if (marketReplay && config.replay) {
    console.log(
      `  MARKET REPLAY (demo vaults only): ${config.replay.vaults.join(", ")} score on mainnet ${iso(marketReplay.fromSec)} to ${iso(marketReplay.lastSec)}, one hour per meeting; prices, tokens and transactions stay live devnet`,
    );
  }
  if (config.forceAction) {
    console.log(
      `  REHEARSAL: SOL_AGENT_FORCE_ACTION=${config.forceAction}: the next meeting of ${config.forceVault ?? "the vault"} that can makes this choice instead of the formula, once (tagged "forced (rehearsal)", never scored)`,
    );
  }
});

// The chain's vault list: read at start and every minute (a vault the web creates is also found on its first request).
// The watch loop does not check while it has no vault (a wake would be used up on no meeting), so it starts after the
// first list, and each coin's loop checks at once when its own vaults go from none to some (the first JUP vault next
// to SOL ones, too).
let watching = false;
const refreshVaults = async () => {
  const before = watchLoops.map((l) => l.vaults().length);
  await agent.refreshVaults({ force: true }).catch((error: unknown) => {
    console.log(`[vaults] could not list the vaults: ${error instanceof Error ? error.message : error}`);
  });
  if (!watching) return;
  watchLoops.forEach((l, i) => {
    if (before[i] === 0 && l.vaults().length > 0) void l.watch.tick();
  });
};
let listTimer: ReturnType<typeof setInterval> | null = null;
if (listVaults) {
  void refreshVaults().then(() => {
    console.log(`[vaults] ${agent.vaults.length} vault(s) on chain for this agent key`);
    for (const w of watches) w.start();
    schedule.start();
    goalWatch.start();
    watching = watches.length > 0 && config.watchMinutes > 0;
  });
  listTimer = setInterval(() => void refreshVaults(), 60_000);
  listTimer.unref();
} else {
  for (const w of watches) w.start();
  schedule.start();
  goalWatch.start();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const w of watches) w.stop();
    schedule.stop();
    goalWatch.stop();
    state?.trySave();
    if (listTimer) clearInterval(listTimer);
    server.close(() => process.exit(0));
  });
}
