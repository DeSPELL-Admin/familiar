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

test("replay routes serve the replayer status and Unichain history", async () => {
  const replayServer = createHttpServer({
    replayer: {
      status: () => [
        { chain: "unichain-sepolia", state: "following", updatedAt: "2026-12-04T00:00:00.000Z" },
        { chain: "hedera-testnet", state: "paused", reason: "stale", updatedAt: "2026-12-04T00:00:00.000Z" },
      ],
      unichainHistory: (minutes = 10080) => ({
        source: "mainnet-replay",
        points: Array.from({ length: minutes }, (_, i) => ({
          at: new Date(i * 60_000).toISOString(),
          price: 1600 + i,
        })),
        volatility24h: 0.03,
        volatility7d: 0.08,
      }),
    },
  });
  await new Promise<void>((resolve) => replayServer.listen(0, "127.0.0.1", resolve));
  const { port } = replayServer.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  try {
    const status = (await (await fetch(`${url}/replay`)).json()) as { chains: { state: string; reason: string }[] };
    assert.equal(status.chains[1]?.state, "paused");
    assert.equal(status.chains[1]?.reason, "stale");

    const history = (await (await fetch(`${url}/replay/history?minutes=3`)).json()) as {
      chain: string;
      points: unknown[];
      volatility24h: number;
    };
    assert.equal(history.chain, "unichain-sepolia");
    assert.equal(history.points.length, 3);
    assert.equal(history.volatility24h, 0.03);

    assert.equal((await fetch(`${url}/replay/history?minutes=0`)).status, 400);
    assert.equal((await fetch(`${url}/replay/history?minutes=99999`)).status, 400);
  } finally {
    replayServer.close();
  }
});

test("replay routes without a replayer", async () => {
  const res = await fetch(`${baseUrl}/replay`);
  assert.deepEqual(await res.json(), { chains: [] });
  assert.equal((await fetch(`${baseUrl}/replay/history`)).status, 503);
});

test("replay history is 503 while the Unichain replayer is off", async () => {
  const offServer = createHttpServer({
    replayer: {
      status: () => [
        { chain: "unichain-sepolia", state: "off", reason: "REPLAYER_ENABLED is not true", updatedAt: "" },
      ],
      unichainHistory: () => {
        throw new Error("must not be read while off");
      },
    },
  });
  await new Promise<void>((resolve) => offServer.listen(0, "127.0.0.1", resolve));
  const { port } = offServer.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/replay/history`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "replayer_off", reason: "REPLAYER_ENABLED is not true" });
  } finally {
    offServer.close();
  }
});

test("GET /collector serves snapshots, the queue and the wake log", async () => {
  const withCollector = createHttpServer({
    collector: {
      status: () => ({ chains: [], off: { "hedera-testnet": "HEDERA_REPLAY_POOL is not set" } }),
      queue: () => ({ running: [], waiting: [], next: [] }),
      wakeLog: () => [],
    },
  });
  await new Promise<void>((resolve) => withCollector.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = withCollector.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/collector`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { off: Record<string, string>; queue: unknown; wakeLog: unknown[] };
    assert.equal(body.off["hedera-testnet"], "HEDERA_REPLAY_POOL is not set");
    assert.deepEqual(body.wakeLog, []);
  } finally {
    withCollector.close();
  }
});

test("GET /hcs and /hcs/vault serve the topic reader's status and a vault's log", async () => {
  const { HcsLog, MemoryTopic, MirrorTopicReader } = await import("./hcs/index.ts");
  const topic = new MemoryTopic();
  const log = new HcsLog({ topicId: "0.0.7001", submitter: topic, log: () => {} });
  const vault = "0x000000000000000000000000000000000000fa01";
  await log.logTierChange({
    chain: "hedera-testnet",
    vault,
    from: 2,
    to: 1,
    by: "owner",
    reason: "The owner lowered the tier",
    meetings: [],
    txHash: null,
    at: "2026-12-05T04:00:00.000Z",
  });
  const reader = new MirrorTopicReader({
    mirrorUrl: "https://m.test",
    topicId: "0.0.7001",
    payer: topic.payer,
    fetch: topic.fetch,
  });
  await reader.poll();
  const hcsServer = createHttpServer({
    hcs: { status: () => ({ ...reader.status(), lastError: null }), vault: (c, v) => reader.vault(c, v) },
  });
  await new Promise<void>((resolve) => hcsServer.listen(0, "127.0.0.1", resolve));
  const { port } = hcsServer.address() as AddressInfo;
  try {
    const status = (await (await fetch(`http://127.0.0.1:${port}/hcs`)).json()) as {
      entries: number;
      hashscan: string;
    };
    assert.equal(status.entries, 1);
    assert.equal(status.hashscan, "https://hashscan.io/testnet/topic/0.0.7001");
    const res = await fetch(`http://127.0.0.1:${port}/hcs/vault?chain=hedera-testnet&vault=${vault}`);
    const body = (await res.json()) as { tierChanges: { entry: { change: { by: string } } }[] };
    assert.deepEqual(
      body.tierChanges.map((t) => t.entry.change.by),
      ["owner"],
    );
    assert.equal((await fetch(`http://127.0.0.1:${port}/hcs/vault?chain=nope&vault=${vault}`)).status, 400);
  } finally {
    hcsServer.close();
  }
  assert.equal((await fetch(`${baseUrl}/hcs/vault?chain=hedera-testnet&vault=${vault}`)).status, 503);
});
