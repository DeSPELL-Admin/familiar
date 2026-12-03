import { loadConfig } from "./config.ts";
import { createHttpServer } from "./http.ts";
import { loadReplayerSettings, Replayer } from "./replayer/index.ts";

const config = loadConfig();
const replayer = new Replayer(loadReplayerSettings());
replayer.start();
for (const status of replayer.status()) {
  if (status.state === "off") console.log(`[replayer:${status.chain}] off: ${status.reason}`);
}
const server = createHttpServer({ replayer });

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

function shutdown(signal: string): void {
  console.log(`familiar-server received ${signal}, closing`);
  void replayer.stop();
  server.close(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
