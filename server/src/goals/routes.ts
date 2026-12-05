/**
 * The owner's goal over HTTP (DES-932), for the goal step, the goal card, Change goal and the "vs. your goal" card:
 *
 *   GET  /goal?chain=&vault=   {chain, vault, record, status, rules, ready}: the vault's goal (`GoalRecord`, null
 *                              without one), where it stood at the last measure (`GoalStatus`, null before one), the
 *                              rules the council judges by (`goalRules`) and whether the goal log has been read
 *                              (`ready`). Public: the goal is on the HCS topic already. 404 for a vault the server does
 *                              not watch.
 *   POST /goal                 body {"chain","vault","goal": VaultGoal}: sets the goal. 200 {record, rules, status, hcs,
 *                              unchanged}. 400 for a malformed body, 404 for a vault the server does not watch, 409 when
 *                              the goal loosens the current one (`reason: "loosens"`, `fields`) or the vault holds
 *                              nothing yet (`reason: "empty"`), 415 for a body not sent as application/json, 502 when
 *                              the HCS write failed (the goal is not set), 503 while the goal log is still being read.
 *                              Only with the vault owner's session for this chain and vault (`X-Familiar-Session`, the
 *                              same check as /chat): 401 without a readable one, 403 when it does not hold.
 *
 * A goal only tightens what the council does, so it takes no signature; the session keeps anyone but the owner from
 * changing what the owner's council judges by.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CHAIN_KEYS,
  type ChainKey,
  type GoalRecord,
  type GoalRules,
  type GoalStatus,
  type Hex,
  isVaultGoal,
  OWNER_SESSION_HEADER,
  OwnerSessionError,
  type VaultGoal,
  verifyOwnerSession,
} from "@familiar/shared";
import { getAddress, isAddress, isAddressEqual } from "viem";
import { errorText } from "../executor/executor.ts";
import { GoalRefused, type GoalSet } from "./book.ts";

export interface GoalView {
  readonly ready: boolean;
  current(chain: ChainKey, vault: Hex): GoalRecord | null;
  status(chain: ChainKey, vault: Hex): GoalStatus | null;
  rules(chain: ChainKey, vault: Hex): GoalRules;
  set(chain: ChainKey, vault: Hex, goal: VaultGoal): Promise<GoalSet>;
  watches(chain: ChainKey, vault: Hex): boolean;
  /** The owner of a vault the chain's factory made, or null, for the owner's session. */
  vaultOwner(chain: ChainKey, vault: Hex): Promise<Hex | null>;
}

const MAX_BODY = 4 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // A page on another site can only POST here with a JSON type after a CORS preflight, which this server never allows.
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new GoalRefused(415, "send the body as application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new GoalRefused(413, "the body is larger than 4 KiB");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new GoalRefused(400, "the body is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new GoalRefused(400, "the body is not an object");
  return body as Record<string, unknown>;
}

function where(chain: unknown, vault: unknown): { chain: ChainKey; vault: Hex } {
  if (typeof chain !== "string" || !(CHAIN_KEYS as readonly string[]).includes(chain)) {
    throw new GoalRefused(400, `chain must be one of ${CHAIN_KEYS.join(", ")}`);
  }
  if (typeof vault !== "string" || !isAddress(vault, { strict: false }))
    throw new GoalRefused(400, "vault is not an address");
  return { chain: chain as ChainKey, vault: getAddress(vault) as Hex };
}

async function checkOwner(view: GoalView, req: IncomingMessage, chain: ChainKey, vault: Hex): Promise<void> {
  try {
    const session = await verifyOwnerSession(req.headers[OWNER_SESSION_HEADER], {
      readOwner: (c, v) => view.vaultOwner(c, v),
    });
    if (session.chain !== chain || !isAddressEqual(session.vault, vault)) {
      throw new GoalRefused(403, `the session is for the vault ${session.vault} on ${session.chain}, not this one`);
    }
  } catch (error) {
    if (error instanceof OwnerSessionError) throw new GoalRefused(error.status, error.message);
    throw error;
  }
}

async function route(view: GoalView, req: IncomingMessage, res: ServerResponse, query: string): Promise<void> {
  const method = req.method ?? "GET";
  if (method === "GET") {
    const params = new URLSearchParams(query);
    const { chain, vault } = where(params.get("chain"), params.get("vault"));
    if (!view.watches(chain, vault)) throw new GoalRefused(404, `the server does not watch ${vault} on ${chain}`);
    send(res, 200, {
      chain,
      vault,
      record: view.current(chain, vault),
      status: view.status(chain, vault),
      rules: view.rules(chain, vault),
      ready: view.ready,
    });
    return;
  }
  if (method === "POST") {
    const body = await readJson(req);
    const { chain, vault } = where(body.chain, body.vault);
    if (!isVaultGoal(body.goal)) {
      throw new GoalRefused(
        400,
        'goal must be {"lossLimit": 0.01 | 0.03 | 0.05, "pace": "normal" | "calm", "endToken": "any" | "token0" | "token1"}',
      );
    }
    if (!view.watches(chain, vault)) throw new GoalRefused(404, `the server does not watch ${vault} on ${chain}`);
    // After the body's checks, so a malformed one costs no chain read.
    await checkOwner(view, req, chain, vault);
    const set = await view.set(chain, vault, body.goal);
    send(res, 200, { ...set, status: view.status(chain, vault) });
    return;
  }
  throw new GoalRefused(405, "GET or POST");
}

/** Handles /goal. Returns false for any other path; 503 with the reason when goals are off. */
export function handleGoalRoute(
  view: GoalView | null,
  offReason: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: string,
): boolean {
  if (path !== "/goal") return false;
  if (!view) {
    send(res, 503, { error: "goals_off", reason: offReason });
    return true;
  }
  route(view, req, res, query).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof GoalRefused) send(res, error.status, error.body);
    else send(res, 502, { error: errorText(error) });
  });
  return true;
}
