import { createServer, type Server, type ServerResponse } from "node:http";
import { CHAIN_KEYS } from "@familiar/shared";

const startedAt = Date.now();

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** HTTP surface of the server. Only /health for now; later issues add their routes here. */
export function createHttpServer(): Server {
  return createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "familiar-server",
        chains: CHAIN_KEYS,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
}
