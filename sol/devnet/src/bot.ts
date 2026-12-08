/**
 * The price-follow bot: keeps our pool's SOL price near CoinGecko's mainnet SOL/USD by swapping in the pool.
 * Appends one JSON line per tick to the follow log (see deployment.ts) and prints a short line.
 *
 *   node sol/devnet/src/bot.ts --cluster localnet --minutes 10
 *   node --env-file=<team key file> sol/devnet/src/bot.ts --cluster devnet
 *
 * Flags: --interval <s> tick (10) · --deadband <pct> no swap within this gap (0.15) · --max-sol <n> largest swap
 * (localnet 10, devnet 0.5; the USDC cap is that much SOL at 1.5x the pool's starting price) · --minutes <n> stop after n minutes (runs until
 * stopped otherwise) · --http <port> serve GET /drift (the live reading from drift.ts) on 127.0.0.1.
 * Env: COINGECKO_API_KEY / COINGECKO_PLAN (optional; keyless uses the public API).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { connect, describeError, loadSigner } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { followLogPath, requireDeployment } from "./deployment.ts";
import { readDrift } from "./drift.ts";
import { FollowBot, type FollowRecord } from "./follow.ts";
import { readPoolState, swapInPool } from "./orca.ts";
import { coinGeckoOptionsFromEnv, fetchSolUsd } from "./reference.ts";

function describe(record: FollowRecord): string {
  const drift = (value: number | null | undefined) =>
    value === null || value === undefined ? "  n/a " : `${value >= 0 ? "+" : ""}${value.toFixed(3)}%`;
  const parts = [
    record.t,
    `ref ${record.referencePrice?.toFixed(4) ?? "n/a"}`,
    `pool ${Number.isNaN(record.poolPriceBefore) ? "n/a" : record.poolPriceBefore.toFixed(4)}`,
    `drift ${drift(record.driftBeforePct)}`,
    record.action,
  ];
  if (record.swap) {
    parts.push(`${record.swap.amount} ${record.swap.input}${record.swap.capped ? " (capped)" : ""}`);
    parts.push(`-> ${record.poolPriceAfter?.toFixed(4)} (${drift(record.driftAfterPct)})`);
    parts.push(record.swap.signature.slice(0, 12));
  }
  if (record.error) parts.push(record.error);
  return parts.join("  ");
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const deployment = requireDeployment(cluster.name);
  const chain = connect(cluster);
  const signer = await loadSigner(cluster);
  if (signer.address !== deployment.authority) {
    console.warn(`[bot] key ${signer.address} is not the pool authority ${deployment.authority}; it needs both tokens`);
  }

  const intervalMs = Number(flags.get("interval") ?? 10) * 1000;
  const maxSol = Number(flags.get("max-sol") ?? (cluster.name === "localnet" ? 10 : 0.5));
  const minutes = flags.has("minutes") ? Number(flags.get("minutes")) : null;
  const logPath = followLogPath(cluster.name);
  mkdirSync(dirname(logPath), { recursive: true });

  const bot = new FollowBot(
    {
      pool: deployment.pool,
      deadbandPct: Number(flags.get("deadband") ?? 0.15),
      maxReferenceAgeMs: 180_000,
      // The keyless public API allows a few calls a minute; 30 s leaves room for sol/data on the same IP.
      referenceRefreshMs: 30_000,
      maxInputSol: BigInt(Math.round(maxSol * 1e9)),
      maxInputUsdc: BigInt(Math.round(maxSol * deployment.initialPrice * 1.5 * 10 ** deployment.usdcDecimals)),
    },
    {
      readPool: () => readPoolState(chain, deployment),
      fetchReference: () => fetchSolUsd(coinGeckoOptionsFromEnv()),
      executeSwap: (swap) => swapInPool(chain, deployment, signer, swap),
      now: Date.now,
    },
  );

  let server: Server | null = null;
  if (flags.has("http")) {
    const port = Number(flags.get("http"));
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error(`--http needs a port, got "${flags.get("http")}"`);
    server = createServer((request, response) => {
      if (request.method !== "GET" || request.url !== "/drift") {
        response.writeHead(404).end();
        return;
      }
      readDrift({ deployment, logPath, readPool: () => readPoolState(chain, deployment) })
        .then((reading) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reading)))
        .catch((error: unknown) => response.writeHead(502).end(JSON.stringify({ error: describeError(error) })));
    });
    // A busy port must not stop the bot: it keeps following the price, only without the HTTP reading.
    server.on("error", (error) => console.error(`[bot] GET /drift not served: ${describeError(error)}`));
    server.listen(port, "127.0.0.1", () => console.log(`[bot] GET http://127.0.0.1:${port}/drift`));
  }

  console.log(`[bot] ${cluster.name} pool ${deployment.pool} · log ${logPath}`);
  const stopAt = minutes === null ? Number.POSITIVE_INFINITY : Date.now() + minutes * 60_000;
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  while (!stopping && Date.now() < stopAt) {
    const started = Date.now();
    const record = await bot.tick();
    appendFileSync(logPath, `${JSON.stringify(record)}\n`);
    console.log(describe(record));
    const wait = intervalMs - (Date.now() - started);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, Math.max(0, stopAt - Date.now()))));
  }
  server?.close();
  console.log("[bot] stopped");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[bot] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
