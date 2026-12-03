import { CollectorService, loadCollectorSettings, replayerReference } from "./collector/index.ts";
import { loadConfig } from "./config.ts";
import { loadExecutorSettingsOrOff } from "./executor/config.ts";
import { Executor } from "./executor/executor.ts";
import { createHttpServer } from "./http.ts";
import { loadReplayerSettingsOrOff, Replayer } from "./replayer/index.ts";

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
// Collector, snapshots, wake check and queue (DES-825). Read-only; on for every chain with a pool line.
const collector = new CollectorService({
  settings: loadCollectorSettings(),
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
const server = createHttpServer({
  replayer,
  collector,
  executor,
  executorOff: executorSettings.state === "off" ? executorSettings.reason : "",
});

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`familiar-server received ${signal}, closing`);
  // Let an in-flight replayer step finish its transaction before exiting.
  await Promise.all([replayer.stop(), collector.stop(), new Promise<void>((resolve) => server.close(() => resolve()))]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
