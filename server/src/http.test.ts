import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { loadConfig } from "./config.ts";
import { createHttpServer } from "./http.ts";

const server = createHttpServer();
let baseUrl = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(() => {
  server.close();
});

test("GET /health returns 200 with both chains", async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; chains: string[] };
  assert.equal(body.status, "ok");
  assert.deepEqual(body.chains, ["unichain-sepolia", "hedera-testnet"]);
});

test("unknown paths return 404", async () => {
  const res = await fetch(`${baseUrl}/nope`);
  assert.equal(res.status, 404);
});

test("loadConfig defaults to 127.0.0.1:3402 and rejects bad ports", () => {
  assert.deepEqual(loadConfig({}), { host: "127.0.0.1", port: 3402 });
  assert.deepEqual(loadConfig({ HOST: "0.0.0.0", PORT: "8080" }), { host: "0.0.0.0", port: 8080 });
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT must be an integer/);
});
