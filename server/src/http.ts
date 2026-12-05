import { createServer, type Server, type ServerResponse } from "node:http";
import { CHAIN_KEYS, type ChainKey, hashscanTopicUrl, type ReplayerChainStatus } from "@familiar/shared";
import { type ChatView, handleChatRoute } from "./agents/chat-routes.ts";
import type { CollectorView } from "./collector/index.ts";
import { type ExecutorView, handleExecutorRoute } from "./executor/routes.ts";
import { type GoalView, handleGoalRoute } from "./goals/routes.ts";
import type { ServedVaultLog, TopicReaderStatus } from "./hcs/index.ts";
import type { ReferenceHistory } from "./replayer/index.ts";
import { handleScorerRoute, type ScorerView } from "./scorer/routes.ts";

const startedAt = Date.now();

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** What the HTTP layer needs from the price replayer. */
export interface ReplayerView {
  status(): ReplayerChainStatus[];
  unichainHistory(minutes?: number): ReferenceHistory;
}

/** What the HTTP layer needs from the HCS topic reader (DES-820). */
export interface HcsView {
  status(): TopicReaderStatus & { lastError: string | null };
  /** The vault's log as the screens read it (`servedVaultLog`). */
  vault(chain: ChainKey, vault: string): ServedVaultLog;
}

export interface HttpDeps {
  replayer?: ReplayerView;
  collector?: CollectorView;
  /** The executor (DES-826); its routes answer 503 with `executorOff` when it is not running. */
  executor?: ExecutorView | null;
  executorOff?: string;
  hcs?: HcsView;
  /** The scorer (DES-828); its routes answer 503 with `scorerOff` when it is not running. */
  scorer?: ScorerView | null;
  scorerOff?: string;
  /** The owner's chat (DES-828); its routes answer 503 with `chatOff` when the council is off. */
  chat?: ChatView | null;
  chatOff?: string;
  /** The owners' goals (DES-932); /goal answers 503 with `goalsOff` when they are off. */
  goals?: GoalView | null;
  goalsOff?: string;
}

const MAX_HISTORY_MINUTES = 7 * 24 * 60;

/** HTTP surface of the server. Later issues add their routes here. */
export function createHttpServer(deps: HttpDeps = {}): Server {
  return createServer((req, res) => {
    // Split instead of `new URL()`: a malformed request target must not throw inside the handler.
    const [path, query = ""] = (req.url ?? "/").split("?", 2);
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "familiar-server",
        chains: CHAIN_KEYS,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
      return;
    }
    if (req.method === "GET" && path === "/replay") {
      sendJson(res, 200, { chains: deps.replayer?.status() ?? [] });
      return;
    }
    if (req.method === "GET" && path === "/replay/history") {
      const unichain = deps.replayer?.status().find((status) => status.chain === "unichain-sepolia");
      if (!deps.replayer || !unichain || unichain.state === "off") {
        // No pool follows the record while the replayer is off, so its history is not anyone's reference price.
        sendJson(res, 503, { error: "replayer_off", reason: unichain?.reason ?? "replayer not running" });
        return;
      }
      const raw = new URLSearchParams(query).get("minutes");
      const minutes = raw === null ? MAX_HISTORY_MINUTES : Number(raw);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_HISTORY_MINUTES) {
        sendJson(res, 400, { error: "minutes must be an integer from 1 to 10080" });
        return;
      }
      sendJson(res, 200, { chain: "unichain-sepolia", ...deps.replayer.unichainHistory(minutes) });
      return;
    }
    if (req.method === "GET" && path === "/collector") {
      // Pool snapshots, the meeting queue and the wake log (why each vault woke, which signals a cooldown ignored).
      const c = deps.collector;
      sendJson(res, 200, c ? { ...c.status(), queue: c.queue(), wakeLog: c.wakeLog() } : { chains: [], off: {} });
      return;
    }
    if (req.method === "GET" && path === "/hcs") {
      // The decision log as read back from the Mirror Node: topic, how far it has read, what it skipped.
      const status = deps.hcs?.status();
      sendJson(res, 200, status ? { ...status, hashscan: hashscanTopicUrl(status.topicId) } : { off: true });
      return;
    }
    if (req.method === "GET" && path === "/hcs/vault") {
      // A vault's decisions and tier changes from the topic: what its scorecard is computed from. Holds are one-message
      // summaries there; those this server ran and still keeps come with their full record (`onTopic`).
      if (!deps.hcs) {
        sendJson(res, 503, { error: "hcs_off", reason: "HEDERA_TOPIC_ID is not set" });
        return;
      }
      const params = new URLSearchParams(query);
      const chain = params.get("chain") as ChainKey | null;
      const vault = params.get("vault") ?? "";
      if (!chain || !CHAIN_KEYS.includes(chain) || !/^0x[0-9a-fA-F]{40}$/.test(vault)) {
        sendJson(res, 400, { error: `chain must be one of ${CHAIN_KEYS.join(", ")} and vault a 0x address` });
        return;
      }
      sendJson(res, 200, { chain, vault, ...deps.hcs.vault(chain, vault) });
      return;
    }
    if (
      handleExecutorRoute(
        deps.executor ?? null,
        deps.executorOff ?? "the executor is not running",
        req,
        res,
        path ?? "/",
        query,
      )
    ) {
      return;
    }
    if (
      handleScorerRoute(
        deps.scorer ?? null,
        deps.scorerOff ?? "the scorer is not running",
        req,
        res,
        path ?? "/",
        query,
      )
    ) {
      return;
    }
    if (handleChatRoute(deps.chat ?? null, deps.chatOff ?? "the council is not running", req, res, path ?? "/")) {
      return;
    }
    if (handleGoalRoute(deps.goals ?? null, deps.goalsOff ?? "goals are off", req, res, path ?? "/", query)) {
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
}
