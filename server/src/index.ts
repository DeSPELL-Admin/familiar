import { goalRules, OUTSIDE_CHAINS } from "@familiar/shared";
import type { ChatView } from "./agents/chat-routes.ts";
import { ChatTurns } from "./agents/chat-turns.ts";
import { councilModel, liveCouncil, loadCouncilSettings } from "./agents/live.ts";
import { CollectorService, loadCollectorSettings, replayerReference } from "./collector/index.ts";
import { loadConfig } from "./config.ts";
import { loadReputationSettings } from "./erc8004/config.ts";
import { loadExecutorSettingsOrOff } from "./executor/config.ts";
import { Executor } from "./executor/executor.ts";
import { GoalBook } from "./goals/book.ts";
import { goalReading } from "./goals/reading.ts";
import type { GoalView } from "./goals/routes.ts";
import { goalSignalSource } from "./goals/signal.ts";
import {
  type HcsLog,
  hcsLogFromEnv,
  lastMeetingOn,
  loadHcsSettingsOrOff,
  servedVaultLog,
  TopicFollower,
  topicReader,
} from "./hcs/index.ts";
import { createHttpServer } from "./http.ts";
import { OutsideFeed, outsidePort, outsideSignalSource } from "./outside/feed.ts";
import { runEvery } from "./replayer/followers.ts";
import { loadReplayerSettingsOrOff, Replayer } from "./replayer/index.ts";
import {
  ChainScoreEvidence,
  executorExecutions,
  executorIdentity,
  loadScorerSettings,
  restoreWhenRead,
  Scorer,
  shortReason,
  ViemScorerChain,
} from "./scorer/index.ts";

const config = loadConfig();
const replayer = new Replayer(loadReplayerSettingsOrOff());
replayer.start();
for (const status of replayer.status()) {
  if (status.state === "off") console.log(`[replayer:${status.chain}] off: ${status.reason}`);
}
const executorSettings = loadExecutorSettingsOrOff();
const executor =
  executorSettings.state === "on"
    ? new Executor({
        wallets: executorSettings.wallets,
        chains: executorSettings.chains,
        reference: replayerReference(replayer),
      })
    : null;
if (executorSettings.state === "off") console.log(`[executor] off: ${executorSettings.reason}`);
else for (const off of executorSettings.off) console.log(`[executor:${off.chain}] off: ${off.reason}`);
// ERC-8004 reputation writer (DES-831): the scorer (DES-828) hands each score to `reputation.writer.give`.
const reputation = loadReputationSettings();
if (reputation.state === "off") console.log(`[reputation] off: ${reputation.reason}`);
else for (const off of reputation.off) console.log(`[reputation:${off.chain}] off: ${off.reason}`);
// HCS decision log (DES-820): read back from the Mirror Node for the scorecard and the wake loop; one writer for the
// council's decisions and the scorer's tier changes, so entries go out in the order they were made.
const hcsSettings = loadHcsSettingsOrOff();
const hcs = hcsSettings.settings
  ? new TopicFollower(topicReader(hcsSettings.settings), hcsSettings.settings.pollSeconds)
  : null;
if (hcs) hcs.start();
else if ("reason" in hcsSettings) console.log(`[hcs] off: ${hcsSettings.reason}`);
// Collector, snapshots, wake check and queue (DES-825). Read-only; on for every chain with a pool line.
const collectorSettings = loadCollectorSettings();
// Market signals outside the pool (DES-933), keyless public APIs: Hedera vaults only. The Unichain pool replays a day of
// mainnet trades, so live market data would not match it.
const outsideFeed = new OutsideFeed();
const outsideSpecs = collectorSettings.chains.filter((c) => OUTSIDE_CHAINS.includes(c.chain));
const outsideBases = Object.fromEntries(outsideSpecs.map((c) => [c.chain, c.spec.base]));
const outsideChains = outsideSpecs.map((c) => c.chain);
if (outsideChains.length) console.log(`[outside] on for ${outsideChains.join(", ")} (Hyperliquid, Coinbase, calendar)`);
const reference = replayerReference(replayer);
// The owners' goals (DES-932), set below with the council: they wake it (`goalSignalSource`) and set each vault's gap.
let goalBook: GoalBook | null = null;
// Set below once the council is on (COUNCIL_MODEL); until then a woken vault's meeting is only logged.
let meet: ReturnType<typeof liveCouncil>["run"] | null = null;
const collector = new CollectorService({
  settings: collectorSettings,
  reference,
  runMeeting: async (job, latest) => {
    if (meet) {
      await meet(job, latest);
      return;
    }
    console.log(
      `[meeting] ${job.chain} ${job.vault} (${job.reasons.join(", ")}) snapshot ${latest()?.hash ?? "none"}: council off`,
    );
  },
  // After a restart the meeting gap counts from the vault's last meeting on the topic, once the topic is read.
  lastMeeting: (chain, vault) => {
    if (!hcs) return null;
    if (!hcs.reader.caughtUp) return undefined;
    return lastMeetingOn(hcs.reader.vault(chain, vault));
  },
  signals: [
    outsideSignalSource(outsideFeed, outsideBases),
    // Nothing reported while the goals are off (no council): the wake check keeps what it had.
    (chain, vault, snapshot) => (goalBook ? goalSignalSource(goalBook)(chain, vault, snapshot) : []),
  ],
  // An hour between automatic wakes on the owner's calm pace, 30 minutes otherwise.
  meetingGapMs: (chain, vault) => (goalBook?.rules(chain, vault) ?? goalRules(null)).meetingGapMin * 60_000,
});
collector.start();
let hcsLog: HcsLog | null = null;
if (hcsSettings.settings) {
  try {
    hcsLog = hcsLogFromEnv(hcsSettings.settings);
  } catch (error) {
    console.log(`[hcs] not written (decisions and tier changes): ${shortReason(error)}`);
  }
}
// A sent move the chain reverted goes on the topic after its decision, for the meeting screen's failure card.
if (executor && hcsLog) {
  const log = hcsLog;
  executor.watchReverted((move) => {
    log.logReverted(move).catch((error: unknown) => {
      console.log(`[hcs] reverted move ${move.txHash} not written: ${shortReason(error)}`);
    });
  });
}
// Scorer (DES-828): scores each executed move against holding, moves the tier ladder and logs tier changes to HCS.
// Decisions reach it from the council (`scorer.observe`).
const scorerSettings = loadScorerSettings(
  Object.fromEntries(collectorSettings.chains.map((c) => [c.chain, c.spec.base])),
);
let scorer: Scorer | null = null;
let scorerRestore: { stop(): void } | null = null;
if (scorerSettings.state === "on") {
  const chain = new ViemScorerChain({ account: scorerSettings.account, chains: scorerSettings.chains });
  scorer = new Scorer({
    chain,
    history: collector,
    executions: executor ? executorExecutions(executor) : { move: async () => ({ status: "pending" }) },
    horizonMs: scorerSettings.horizonMs,
    log: hcsLog,
    // Each score's three agent results go to ERC-8004 under the owner's agent wallet identity (looked up, never made).
    reputation: reputation.state === "on" ? reputation.writer : null,
    ...(executor ? { identity: executorIdentity(executor, async (c, v) => (await chain.tiers(c, v)).owner) } : {}),
    // The chat route answers what the owner sends; it pushes nothing. The screen shows each tier change from the HCS
    // log, so the notice is only logged.
    notify: async (c, v, text) => console.log(`[scorer:chat] ${c} ${v}: ${text}`),
    // After a restart: the scorer's own ERC-8004 results and the vaults' moves, read with the collector's log feeds.
    evidence: new ChainScoreEvidence({
      sources: (c, filters, lookbackMs) => collector.logSource(c, filters, lookbackMs),
      scorer: reputation.state === "on" ? reputation.writer.scorer : chain.address,
      registries: reputation.state === "on" ? reputation.writer.registries() : {},
    }),
  });
  scorer.start();
  console.log(`[scorer] on as ${chain.address} for ${scorer.chains().join(", ")}`);
  // Its ledger lives in memory: once the topic is read, each vault's comes back from the topic and the chain.
  if (hcs) scorerRestore = restoreWhenRead(scorer, hcs.reader);
  else console.log("[scorer] HCS reading is off, so a restart starts the ledger empty");
  for (const off of scorerSettings.off) console.log(`[scorer:${off.chain}] off: ${off.reason}`);
} else {
  console.log(`[scorer] off: ${scorerSettings.reason}`);
}
// Agent council (DES-819) on the chains the executor sends on: woken vaults meet, Kit acts through the executor and
// logs to HCS, and the scorer takes each decision.
const councilSettings = loadCouncilSettings();
// The owner's chat over HTTP (POST /chat), on when the council is. Only the vault's owner may send a line: the route
// checks the owner's session against the vault's on-chain owner, read through the executor.
let chat: ChatTurns | null = null;
let chatView: ChatView | null = null;
// The owners' goals (DES-932), on with the council: set over POST /goal, written to HCS first and read back from it
// after a restart; each vault with a goal is measured once a minute.
let goalsView: GoalView | null = null;
const goalsStop = new AbortController();
let goalsLoop: Promise<void> | null = null;
const chatOff = councilSettings.state === "off" ? councilSettings.reason : "the executor is off";
if (councilSettings.state === "off") console.log(`[council] off: ${councilSettings.reason}`);
else if (!executor || executorSettings.state === "off") console.log("[council] off: the executor is off");
else {
  const live = liveCouncil({
    model: councilModel(councilSettings.model),
    chains: executorSettings.chains,
    pools: Object.fromEntries(collectorSettings.chains.map((c) => [c.chain, c.spec])),
    history: collector,
    reference,
    executor,
    hcs: hcsLog,
    scorer,
    outside: outsidePort(outsideFeed, outsideChains),
    // Set just below: meetings start only after the server is up.
    goal: (c, v) => goalBook?.current(c, v) ?? null,
  });
  meet = live.run;
  const book = new GoalBook({
    topic: hcs ? hcs.reader : null,
    log: hcsLog,
    reader: {
      async read(chain, vault) {
        const state = await live.ports.vaults.read(chain, vault);
        const info = await live.ports.pools.info(chain, state.poolId);
        const snapshot = collector.snapshot(chain, state.poolId);
        if (!snapshot) throw new Error(`no ${chain} snapshot of the vault's pool yet`);
        return goalReading(state, info, snapshot);
      },
    },
  });
  goalBook = book;
  goalsView = {
    get ready() {
      return book.ready;
    },
    current: (c, v) => book.current(c, v),
    status: (c, v) => book.status(c, v),
    rules: (c, v) => book.rules(c, v),
    set: (c, v, goal) => book.set(c, v, goal),
    watches: (c, v) => collector.watches(c, v),
    vaultOwner: (c, v) => executor.vaultOwner(c, v),
  };
  goalsLoop = runEvery(60_000, () => book.refreshAll(collector.watched()), goalsStop.signal);
  const turns = new ChatTurns({
    chat: live.chat,
    exclusive: live.exclusive,
    vault: live.vault,
    chains: live.chains,
    watches: (c, v) => collector.watches(c, v),
    snapshot: (c, poolId) => collector.snapshot(c, poolId),
    stackToken: live.stackToken,
    // The goal a line asks for is checked against the vault's goal now (DES-931 with DES-932).
    goal: (c, v) => goalBook?.current(c, v) ?? null,
    // The owner's meeting starts the 30-minute gap for automatic wakes, as a woken one does.
    meetingStarted: (c, v) => collector.meetingStarted(c, v),
  });
  chat = turns;
  chatView = {
    send: (input) => turns.send(input),
    turn: (id) => turns.turn(id),
    vaultOwner: (c, v) => executor.vaultOwner(c, v),
  };
  console.log(`[council] on (${councilSettings.model}) for ${live.chains.join(", ")}${hcsLog ? "" : ", HCS log off"}`);
}
const server = createHttpServer({
  replayer,
  collector,
  executor,
  executorOff: executorSettings.state === "off" ? executorSettings.reason : "",
  ...(hcs
    ? {
        hcs: {
          status: () => hcs.status(),
          vault: (chain, vault) =>
            servedVaultLog(hcs.reader.vault(chain, vault), (id) => hcsLog?.heldRecord(id) ?? null),
        },
      }
    : {}),
  scorer,
  scorerOff: scorerSettings.state === "off" ? scorerSettings.reason : "",
  chat: chatView,
  chatOff,
  goals: goalsView,
  goalsOff: chatOff,
});

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

function stopGoals(): Promise<void> | null {
  goalsStop.abort();
  return goalsLoop;
}

async function shutdown(signal: string): Promise<void> {
  console.log(`familiar-server received ${signal}, closing`);
  // Let an in-flight replayer step finish its transaction before exiting. The HCS writer closes once its writers are
  // done: the meetings still running (collector.stop waits for the queue; chat.close refuses new chat turns, so a POST
  // that arrives while the server closes cannot open one, and waits for the running ones), and the scorer.
  await Promise.all([
    replayer.stop(),
    Promise.all([collector.stop(), scorer?.stop(), chat?.close()]).then(() => hcsLog?.close()),
    hcs?.stop(),
    scorerRestore?.stop(),
    stopGoals(),
    new Promise<void>((resolve) => server.close(() => resolve())),
  ]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
