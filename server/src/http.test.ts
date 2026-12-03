import assert from "node:assert/strict";
import { type AddressInfo, connect } from "node:net";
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

test("a malformed request target does not crash the server", async () => {
  const { port } = server.address() as AddressInfo;
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () =>
      socket.write("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
    );
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
  assert.match(reply, /^HTTP\/1\.1 404/);
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
});

test("loadConfig defaults to 127.0.0.1:3402 and rejects bad ports", () => {
  assert.deepEqual(loadConfig({}), { host: "127.0.0.1", port: 3402 });
  assert.deepEqual(loadConfig({ HOST: "0.0.0.0", PORT: "8080" }), { host: "0.0.0.0", port: 8080 });
  assert.deepEqual(loadConfig({ HOST: "", PORT: "" }), { host: "127.0.0.1", port: 3402 });
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT must be an integer/);
  assert.throws(() => loadConfig({ PORT: "0" }), /PORT must be an integer/);
});
