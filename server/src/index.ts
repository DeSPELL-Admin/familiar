import { CollectorService, loadCollectorSettings, replayerReference } from "./collector/index.ts";
import { loadConfig } from "./config.ts";
import { loadReputationSettings } from "./erc8004/config.ts";
import { loadExecutorSettingsOrOff } from "./executor/config.ts";
import { Executor } from "./executor/executor.ts";
import { type HcsLog, hcsLogFromEnv, loadHcsSettingsOrOff, TopicFollower, topicReader } from "./hcs/index.ts";
import { createHttpServer } from "./http.ts";
import { loadReplayerSettingsOrOff, Replayer } from "./replayer/index.ts";
import {
  executorExecutions,
  executorIdentity,
  loadScorerSettings,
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
    ? new Executor({ wallets: executorSettings.wallets, chains: executorSettings.chains })
    : null;
if (executorSettings.state === "off") console.log(`[executor] off: ${executorSettings.reason}`);
else for (const off of executorSettings.off) console.log(`[executor:${off.chain}] off: ${off.reason}`);
// ERC-8004 reputation writer (DES-831): the scorer (DES-828) hands each score to `reputation.writer.give`.
const reputation = loadReputationSettings();
if (reputation.state === "off") console.log(`[reputation] off: ${reputation.reason}`);
else for (const off of reputation.off) console.log(`[reputation:${off.chain}] off: ${off.reason}`);
// Collector, snapshots, wake check and queue (DES-825). Read-only; on for every chain with a pool line.
const collectorSettings = loadCollectorSettings();
const collector = new CollectorService({
  settings: collectorSettings,
  reference: replayerReference(replayer),
  // The council meets here once its ports (vault reads, simulation, executor, HCS log) have real implementations;
  // until then a woken vault's meeting is only logged with the snapshot it would use.
  runMeeting: async (job, snapshot) => {
    console.log(
      `[meeting] ${job.chain} ${job.vault} (${job.reasons.join(", ")}) snapshot ${snapshot?.hash ?? "none"}: council not connected yet`,
    );
  },
});
collector.start();
// HCS decision log (DES-820): read back from the Mirror Node for the scorecard. Writing starts once the council is
// connected (it gets `hcsLogFromEnv` as its `logDecision`).
const hcsSettings = loadHcsSettingsOrOff();
const hcs = hcsSettings.settings
  ? new TopicFollower(topicReader(hcsSettings.settings), hcsSettings.settings.pollSeconds)
  : null;
if (hcs) hcs.start();
else if ("reason" in hcsSettings) console.log(`[hcs] off: ${hcsSettings.reason}`);
// Scorer (DES-828): scores each executed move against holding, moves the tier ladder and logs tier changes to HCS.
// Decisions reach it from the council (`scorer.observe`) once the council is connected.
const scorerSettings = loadScorerSettings(
  Object.fromEntries(collectorSettings.chains.map((c) => [c.chain, c.spec.base])),
);
let tierLog: HcsLog | null = null;
let scorer: Scorer | null = null;
if (scorerSettings.state === "on") {
  if (hcsSettings.settings) {
    try {
      tierLog = hcsLogFromEnv(hcsSettings.settings);
    } catch (error) {
      console.log(`[scorer] tier changes not logged to HCS: ${shortReason(error)}`);
    }
  }
  const chain = new ViemScorerChain({ account: scorerSettings.account, chains: scorerSettings.chains });
  scorer = new Scorer({
    chain,
    history: collector,
    executions: executor ? executorExecutions(executor) : { move: async () => ({ status: "pending" }) },
    horizonMs: scorerSettings.horizonMs,
    log: tierLog,
    // Each score's three agent results go to ERC-8004 under the owner's agent wallet identity (looked up, never made).
    reputation: reputation.state === "on" ? reputation.writer : null,
    ...(executor ? { identity: executorIdentity(executor, async (c, v) => (await chain.tiers(c, v)).owner) } : {}),
    // The owner's chat comes with the council; until then the notice is only logged.
    notify: async (c, v, text) => console.log(`[scorer:chat] ${c} ${v}: ${text}`),
  });
  scorer.start();
  console.log(`[scorer] on as ${chain.address} for ${scorer.chains().join(", ")}`);
  for (const off of scorerSettings.off) console.log(`[scorer:${off.chain}] off: ${off.reason}`);
} else {
  console.log(`[scorer] off: ${scorerSettings.reason}`);
}
const server = createHttpServer({
  replayer,
  collector,
  executor,
  executorOff: executorSettings.state === "off" ? executorSettings.reason : "",
  ...(hcs ? { hcs: { status: () => hcs.status(), vault: (chain, vault) => hcs.reader.vault(chain, vault) } } : {}),
  scorer,
  scorerOff: scorerSettings.state === "off" ? scorerSettings.reason : "",
});

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`familiar-server received ${signal}, closing`);
  // Let an in-flight replayer step finish its transaction before exiting.
  await Promise.all([
    replayer.stop(),
    collector.stop(),
    hcs?.stop(),
    scorer?.stop().then(() => tierLog?.close()),
    new Promise<void>((resolve) => server.close(() => resolve())),
  ]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
