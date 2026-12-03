import { loadConfig } from "./config.ts";
import { createHttpServer } from "./http.ts";

const config = loadConfig();
const server = createHttpServer();

server.listen(config.port, config.host, () => {
  console.log(`familiar-server listening on http://${config.host}:${config.port}`);
});

function shutdown(signal: string): void {
  console.log(`familiar-server received ${signal}, closing`);
  server.close(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
