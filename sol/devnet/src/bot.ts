/**
 * The price-follow bot: keeps one of our pools near CoinGecko's mainnet price of its token A (SOL/USD for the SOL
 * pool, JUP/USD for the JUP pool) by swapping in the pool.
 * Appends one JSON line per tick to the pool's follow log (see deployment.ts) and prints a short line.
 *
 *   node sol/devnet/src/bot.ts --cluster localnet --minutes 10 [--pair jup]
 *   node --env-file=<team key file> sol/devnet/src/bot.ts --cluster devnet [--pair jup]
 *
 * Flags: --pair sol|jup (sol) · --interval <s> tick (10) · --deadband <pct> no swap within this gap (0.15) ·
 * --max-sol <n> largest SOL swap (localnet 10, devnet 0.5) or, for JUP, --max-usd <n> largest swap in dollars at the
 * pool's starting price (localnet 600, devnet 30, the size of 0.5 SOL at $60); the USDC cap is 1.5x the token A cap's
 * value · --minutes <n> stop after n minutes (runs until
 * stopped otherwise) · --http <port> serve GET /drift (the live reading from drift.ts) and GET /health on
 * --http-host (127.0.0.1) · --dry-run read the pool and plan swaps but send nothing (no key needed).
 * Env: COINGECKO_API_KEY / COINGECKO_PLAN (optional; keyless uses the public API). SOL_BOT_DRY_RUN=true is --dry-run.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { connect, describeError, loadSigner } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { followLogPath } from "./deployment.ts";
import { readDrift } from "./drift.ts";
import { FollowBot, type FollowRecord } from "./follow.ts";
import { readPoolState, swapInPool } from "./orca.ts";
import { parsePairId, requirePair } from "./pair.ts";
import { coinGeckoOptionsFromEnv, fetchUsdPrice } from "./reference.ts";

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
  if (record.swap && record.action === "dry-run") {
    parts.push(
      `would swap ${record.swap.amount} ${record.swap.input}${record.swap.capped ? " (capped)" : ""}, not sent`,
    );
  } else if (record.swap) {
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
  const deployment = requirePair(cluster.name, parsePairId(flags.get("pair")));
  const chain = connect(cluster);
  const dryRun = flags.has("dry-run") || /^(1|true|yes)$/i.test(process.env.SOL_BOT_DRY_RUN?.trim() ?? "");
  // A dry run only reads, so it never loads a key.
  const signer = dryRun ? null : await loadSigner(cluster);
  if (signer && signer.address !== deployment.authority) {
    console.warn(`[bot] key ${signer.address} is not the pool authority ${deployment.authority}; it needs both tokens`);
  }

  const intervalMs = Number(flags.get("interval") ?? 10) * 1000;
  // Largest swap of token A, in whole tokens. The SOL pool keeps its old --max-sol; the JUP pool sizes it in dollars.
  const otherSizeFlag = deployment.id === "sol" ? "max-usd" : "max-sol";
  if (flags.has(otherSizeFlag)) throw new Error(`--${otherSizeFlag} is not for the ${deployment.symbolA} pool`);
  const maxA =
    deployment.id === "sol"
      ? Number(flags.get("max-sol") ?? (cluster.name === "localnet" ? 10 : 0.5))
      : Number(flags.get("max-usd") ?? (cluster.name === "localnet" ? 600 : 30)) / deployment.initialPrice;
  if (!(maxA > 0)) throw new Error("--max-sol / --max-usd must be > 0");
  const minutes = flags.has("minutes") ? Number(flags.get("minutes")) : null;
  const logPath = followLogPath(cluster.name, deployment.id);
  mkdirSync(dirname(logPath), { recursive: true });

  const bot = new FollowBot(
    {
      pool: deployment.pool,
      deadbandPct: Number(flags.get("deadband") ?? 0.15),
      maxReferenceAgeMs: 180_000,
      // The keyless public API allows a few calls a minute; 30 s leaves room for sol/data on the same IP. A second
      // (JUP) bot on the same IP without a key asks every 60 s, so the two together stay at the SOL bot's old rate.
      referenceRefreshMs: deployment.id === "sol" || process.env.COINGECKO_API_KEY ? 30_000 : 60_000,
      symbolA: deployment.symbolA,
      maxInputA: BigInt(Math.round(maxA * 10 ** deployment.decimalsA)),
      maxInputB: BigInt(Math.round(maxA * deployment.initialPrice * 1.5 * 10 ** deployment.decimalsB)),
      dryRun,
    },
    {
      readPool: () => readPoolState(chain, deployment),
      fetchReference: () => fetchUsdPrice(deployment.coinId, deployment.symbolA, coinGeckoOptionsFromEnv()),
      executeSwap: (swap) => {
        if (!signer) throw new Error("dry run: no swaps are sent");
        return swapInPool(chain, deployment, signer, swap);
      },
      now: Date.now,
    },
  );

  let server: Server | null = null;
  const startedMs = Date.now();
  let lastTickMs: number | null = null;
  let errorsInARow = 0;
  /** Late when no tick has finished for three intervals (plus slack for a slow RPC). */
  const lateAfterMs = intervalMs * 3 + 30_000;
  /** Healthy while ticks keep finishing (the first one within `lateAfterMs` of start) and not every one fails. */
  const healthy = (now: number) => now - (lastTickMs ?? startedMs) <= lateAfterMs && errorsInARow < 6;
  // A tick stuck on a hung request never returns to the loop, and compose does not restart an unhealthy container.
  // So past twice the late limit the bot exits, and the restart policy starts a fresh one.
  const watchdog = setInterval(() => {
    const quietMs = Date.now() - (lastTickMs ?? startedMs);
    if (quietMs > lateAfterMs * 2) {
      console.error(`[bot] no tick for ${Math.round(quietMs / 1000)} s: exiting`);
      process.exit(1);
    }
  }, 10_000);
  watchdog.unref();
  if (flags.has("http")) {
    const port = Number(flags.get("http"));
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error(`--http needs a port, got "${flags.get("http")}"`);
    const host = flags.get("http-host") ?? "127.0.0.1";
    server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        const ok = healthy(Date.now());
        response.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(
          JSON.stringify({
            ok,
            cluster: cluster.name,
            dryRun,
            lastTick: lastTickMs && new Date(lastTickMs).toISOString(),
            errorsInARow,
          }),
        );
        return;
      }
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
    server.listen(port, host, () => console.log(`[bot] GET http://${host}:${port}/drift and /health`));
  }

  console.log(
    `[bot] ${cluster.name} ${deployment.symbolA}/USDC pool ${deployment.pool} · log ${logPath}${dryRun ? " · dry run (no swaps sent)" : ""}`,
  );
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
    lastTickMs = Date.now();
    errorsInARow = record.action === "error" ? errorsInARow + 1 : 0;
    appendFileSync(logPath, `${JSON.stringify(record)}\n`);
    console.log(describe(record));
    const wait = intervalMs - (Date.now() - started);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, Math.max(0, stopAt - Date.now()))));
  }
  clearInterval(watchdog);
  server?.close();
  console.log("[bot] stopped");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[bot] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
