/**
 * Settings from the environment. Keys are only read here and handed to the part that uses them; nothing logs them.
 * The names start with SOL_AGENT_ so they do not clash with the Ethereum server's (HOST, PORT, COUNCIL_MODEL) in the
 * shared root .env.local.
 *
 *   SOL_AGENT_HOST, SOL_AGENT_PORT   HTTP API (default 127.0.0.1:3431)
 *   SOL_AGENT_ADMIN_TOKEN            turns on the POST routes (run a meeting, answer a signature request)
 *   SOL_AGENT_MODEL                  claude (needs ANTHROPIC_API_KEY) or scripted (fixed answers, no model calls; default)
 *   SOL_AGENT_RPC_URL                RPC for the Memo log; default SOLANA_DEVNET_RPC_URL (the name sol/devnet uses).
 *                                    HTTP only: confirmations are polled, no websocket
 *   SOL_AGENT_CLUSTER                devnet (default) or localnet: which Explorer links to write. Never mainnet.
 *   SOL_AGENT_EXPLORER_RPC_URL       localnet only: the public RPC the Explorer links point at (default: the RPC URL
 *                                    without its user, password, query and fragment, so an API key never lands in a link)
 *   SOL_AGENT_PRIVATE_KEY            the agent key, base58 64 bytes: fee payer only, the program never lets it withdraw
 *   SOL_AGENT_DATA                   demo (default: the SPEC's numbers in memory) or coingecko (sol/data with
 *                                    COINGECKO_API_KEY / COINGECKO_PLAN; keyless when no key): CoinGecko reads, the
 *                                    scoring tools, our devnet pool's price and stake pool ratio (SOLANA_DEVNET_RPC_URL,
 *                                    default the public devnet RPC; reads only)
 *   SOL_AGENT_PROGRAM                demo (default: the in-memory demo vault) or chain: the vault program on chain
 *                                    (sol/program, DES-961) over SOL_AGENT_RPC_URL with the agent key. The vaults are
 *                                    the ones whose agent is this key. Needs SOL_AGENT_DATA=coingecko (the token check
 *                                    reads the vault's real mints)
 *   SOL_AGENT_SCORE_HOURS            hours after an action before it is scored against its baseline (default 24)
 *   SOL_AGENT_WATCH_MINUTES          with coingecko data, how often the outside signals are checked between meetings
 *                                    (default 5; 0 turns the watch loop off). The derivatives history is sol/data's
 *                                    collector file (SOL_SIGNALS_SAMPLES, default ~/.familiar/sol-data/
 *                                    derivatives-samples.jsonl), read only
 *   SOL_AGENT_MEETING_EVERY_MINUTES  every vault meets at least this often, signal or not (default 60; 0 = only on
 *                                    signals and requests). A vault that met since then for another reason waits
 *   SOL_AGENT_STATE_DIR              a folder for the state file (state.json): meetings, signature requests, scores,
 *                                    tier changes and the Memo log kept across restarts. Unset = memory only
 *   SOL_AGENT_FORCE_ACTION           rehearsals only, never in production: range_move makes the next meeting that can
 *                                    move the range choose a move instead of the formula, once. Tagged "forced
 *                                    (rehearsal)" everywhere and never scored; the tier, limits and owner's signature
 *                                    still apply. Unset (default) for none
 *   SOL_AGENT_FORCE_VAULT            the vault the forced choice is for; needed with SOL_AGENT_PROGRAM=chain (the agent
 *                                    may run vaults other people made), optional with the one demo vault
 *   SOL_AGENT_REPLAY_VAULTS          demo vaults only (DES-1042): comma-separated vault addresses whose move, rebalance
 *                                    and LST economics read a recorded mainnet window, one hour on per meeting, instead
 *                                    of today's market (market-replay.ts). Their meetings say so; prices, tokens and
 *                                    transactions stay live devnet. Needs SOL_AGENT_DATA=coingecko. Unset (default) for none
 *   SOL_AGENT_REPLAY_FILE            the window: a replay snapshot (scripts/replay.ts format), relative to sol/agent
 *                                    (default replay-windows/sol-usdc.json)
 *   SOL_AGENT_REPLAY_FROM            the window's first replayed hour (ISO, on the hour); default the first hour with
 *                                    a full lookback
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cluster } from "./memo.ts";
import { FORCE_ACTIONS, type ForceAction } from "./types.ts";

export interface AgentConfig {
  host: string;
  port: number;
  adminToken: string | null;
  model: "claude" | "scripted";
  data: "demo" | "coingecko";
  program: "demo" | "chain";
  scoreHours: number;
  watchMinutes: number;
  meetingEveryMinutes: number;
  stateDir: string | null;
  /** sol/data's collector file of derivatives samples. */
  samplesFile: string;
  solana: { http: string; cluster: Cluster; secret: string } | null;
  /** Why the Memo log is off-chain, when it is. */
  memoOff: string | null;
  /** A rehearsal's one forced choice, or null (the default). */
  forceAction: ForceAction | null;
  /** The vault it is for; null = any (only with the demo vault). */
  forceVault: string | null;
  /** Demo vaults whose scoring reads a mainnet replay (DES-1042); null = none. */
  replay: { vaults: string[]; file: string; fromSec: number | null } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const port = Number(env.SOL_AGENT_PORT ?? 3431);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SOL_AGENT_PORT must be a port number");
  const rawModel = env.SOL_AGENT_MODEL?.trim().toLowerCase() || "scripted";
  if (rawModel !== "claude" && rawModel !== "scripted") throw new Error("SOL_AGENT_MODEL must be claude or scripted");
  if (rawModel === "claude" && !env.ANTHROPIC_API_KEY?.trim())
    throw new Error("SOL_AGENT_MODEL=claude needs ANTHROPIC_API_KEY");
  const rpc = env.SOL_AGENT_RPC_URL?.trim() || env.SOLANA_DEVNET_RPC_URL?.trim();
  const secret = env.SOL_AGENT_PRIVATE_KEY?.trim();
  const clusterName = env.SOL_AGENT_CLUSTER?.trim() || "devnet";
  if (clusterName === "mainnet-beta" || clusterName === "mainnet") throw new Error("the agent never runs on mainnet");
  if (clusterName !== "devnet" && clusterName !== "localnet")
    throw new Error("SOL_AGENT_CLUSTER must be devnet or localnet");
  const data = env.SOL_AGENT_DATA?.trim().toLowerCase() || "demo";
  if (data !== "demo" && data !== "coingecko") throw new Error("SOL_AGENT_DATA must be demo or coingecko");
  const program = env.SOL_AGENT_PROGRAM?.trim().toLowerCase() || "demo";
  if (program !== "demo" && program !== "chain") throw new Error("SOL_AGENT_PROGRAM must be demo or chain");
  if (program === "chain" && data !== "coingecko")
    throw new Error("SOL_AGENT_PROGRAM=chain needs SOL_AGENT_DATA=coingecko");
  if (program === "chain" && !(rpc && secret)) {
    throw new Error(
      "SOL_AGENT_PROGRAM=chain needs an RPC (SOL_AGENT_RPC_URL) and the agent key (SOL_AGENT_PRIVATE_KEY)",
    );
  }
  const scoreHours = Number(env.SOL_AGENT_SCORE_HOURS?.trim() || 24);
  if (!(scoreHours > 0) || scoreHours > 24 * 30) throw new Error("SOL_AGENT_SCORE_HOURS must be hours, up to 720");
  const watchMinutes = Number(env.SOL_AGENT_WATCH_MINUTES?.trim() || 5);
  if (!Number.isInteger(watchMinutes) || watchMinutes < 0 || watchMinutes > 60)
    throw new Error("SOL_AGENT_WATCH_MINUTES must be whole minutes, 0 to 60");
  const meetingEveryMinutes = Number(env.SOL_AGENT_MEETING_EVERY_MINUTES?.trim() || 60);
  if (!Number.isInteger(meetingEveryMinutes) || meetingEveryMinutes < 0 || meetingEveryMinutes > 24 * 60)
    throw new Error("SOL_AGENT_MEETING_EVERY_MINUTES must be whole minutes, 0 to 1440");
  const stateDir = env.SOL_AGENT_STATE_DIR?.trim() || null;
  const rawForce = env.SOL_AGENT_FORCE_ACTION?.trim().toLowerCase() || null;
  if (rawForce !== null && !(FORCE_ACTIONS as readonly string[]).includes(rawForce)) {
    throw new Error(`SOL_AGENT_FORCE_ACTION must be ${FORCE_ACTIONS.join(" or ")}, or unset`);
  }
  const forceAction = rawForce as ForceAction | null;
  const forceVault = env.SOL_AGENT_FORCE_VAULT?.trim() || null;
  if (forceAction && program === "chain" && !forceVault) {
    throw new Error(
      "SOL_AGENT_FORCE_ACTION with SOL_AGENT_PROGRAM=chain needs SOL_AGENT_FORCE_VAULT (the rehearsal vault)",
    );
  }
  const replayVaults = (env.SOL_AGENT_REPLAY_VAULTS ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  let replay: AgentConfig["replay"] = null;
  if (replayVaults.length > 0) {
    if (data !== "coingecko") throw new Error("SOL_AGENT_REPLAY_VAULTS needs SOL_AGENT_DATA=coingecko");
    const bad = replayVaults.filter((v) => !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v));
    if (bad.length > 0) throw new Error(`SOL_AGENT_REPLAY_VAULTS: not a vault address: ${bad.join(", ")}`);
    const rawFrom = env.SOL_AGENT_REPLAY_FROM?.trim() || null;
    // With its zone (Z or ±hh:mm): a bare time would be read in the machine's own zone.
    const zoned = rawFrom === null || /(Z|[+-]\d\d:\d\d)$/.test(rawFrom);
    const fromMs = rawFrom === null ? null : Date.parse(rawFrom);
    if (!zoned || (fromMs !== null && !(Number.isFinite(fromMs) && fromMs % 3_600_000 === 0)))
      throw new Error("SOL_AGENT_REPLAY_FROM must be an ISO time on the hour with its zone (e.g. 2026-11-12T00:00Z)");
    replay = {
      vaults: [...new Set(replayVaults)],
      file: env.SOL_AGENT_REPLAY_FILE?.trim() || "replay-windows/sol-usdc.json",
      fromSec: fromMs === null ? null : fromMs / 1000,
    };
  }
  const samplesFile =
    env.SOL_SIGNALS_SAMPLES?.trim() || join(homedir(), ".familiar", "sol-data", "derivatives-samples.jsonl");
  let solana: AgentConfig["solana"] = null;
  let memoOff: string | null = null;
  if (rpc && secret) {
    const cluster: Cluster =
      clusterName === "devnet" ? "devnet" : { custom: publicUrl(env.SOL_AGENT_EXPLORER_RPC_URL?.trim() || rpc) };
    solana = {
      http: rpc,
      cluster,
      secret,
    };
  } else {
    memoOff = !rpc ? "no SOL_AGENT_RPC_URL or SOLANA_DEVNET_RPC_URL" : "SOL_AGENT_PRIVATE_KEY is not set";
  }
  return {
    host: env.SOL_AGENT_HOST?.trim() || "127.0.0.1",
    port,
    adminToken: env.SOL_AGENT_ADMIN_TOKEN?.trim() || null,
    model: rawModel,
    data,
    program,
    scoreHours,
    watchMinutes,
    meetingEveryMinutes,
    stateDir,
    samplesFile,
    solana,
    memoOff,
    forceAction,
    forceVault,
    replay,
  };
}

/** The URL without user, password, query or fragment: what may be printed or put in a link. */
export function publicUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "(invalid URL)";
  }
}

/** Only the scheme and host, for logs (a provider's API key often sits in the path). */
export function hostOf(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "(invalid URL)";
  }
}
