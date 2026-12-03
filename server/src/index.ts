import { loadConfig } from "./config.ts";
import { createHttpServer } from "./http.ts";
import { loadReplayerSettingsOrOff, Replayer } from "./replayer/index.ts";

const config = loadConfig();
const replayer = new Replayer(loadReplayerSettingsOrOff());
replayer.start();
for (const status of replayer.status()) {
  if (status.state === "off") console.log(`[replayer:${status.chain}] off: ${status.reason}`);
}
const server = createHttpServer({ replayer });

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`familiar-server received ${signal}, closing`);
  // Let an in-flight replayer step finish its transaction before exiting.
  await Promise.all([replayer.stop(), new Promise<void>((resolve) => server.close(() => resolve()))]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
