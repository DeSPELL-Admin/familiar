/**
 * The executor's HTTP routes (DES-826), for the vault page (DES-827) and the signature card (DES-829):
 *
 *   GET  /agents/:owner             the owner's agent wallet, its gas and ERC-8004 identity on each chain
 *   POST /agents/:owner/identity    registers the agent wallet in the ERC-8004 registry, paid from its gas; body
 *                                   {"chain"?}: one chain, or every chain when left out. Only with the owner's session
 *                                   (`X-Familiar-Session`, `@familiar/shared` session.ts) for one of their vaults:
 *                                   401 without one, 403 when it is not that owner's or no longer holds
 *   GET  /signatures?chain&vault    the owner's signature requests, newest first
 *   GET  /signatures/:id            one request, with the EIP-712 typed data for eth_signTypedData_v4
 *   POST /signatures/:id            body {"signature"}: the owner's signature; the agent wallet sends the move
 *   GET  /executions?chain&vault    the agent's hand-offs and what became of them
 *
 * No key ever leaves the executor; these routes return addresses, records and transaction links.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CHAIN_KEYS,
  type ChainKey,
  type Hex,
  OWNER_SESSION_HEADER,
  type OwnerSession,
  OwnerSessionError,
  verifyOwnerSession,
} from "@familiar/shared";
import { getAddress, isAddress, isAddressEqual, isHex } from "viem";
import { type AgentStatus, type ExecutionRecord, errorText, type SignatureRequestRecord } from "./executor.ts";
import type { AgentIdentity } from "./identity.ts";

/** What the routes need from the executor. */
export interface ExecutorView {
  chains(): ChainKey[];
  agentStatus(owner: Hex): Promise<AgentStatus>;
  registerIdentity(chain: ChainKey, owner: Hex): Promise<AgentIdentity>;
  /** The owner of a vault the chain's factory made, or null (for the owner's session). */
  vaultOwner(chain: ChainKey, vault: Hex): Promise<Hex | null>;
  executions(filter?: { chain?: ChainKey; vault?: Hex }): ExecutionRecord[];
  signatureRequests(filter?: { chain?: ChainKey; vault?: Hex }): SignatureRequestRecord[];
  signatureRequest(id: string): SignatureRequestRecord | null;
  submitSignature(id: string, signature: Hex): Promise<SignatureRequestRecord>;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value)));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "the body is larger than 16 KiB");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError(400, "the body is not an object");
  return body as Record<string, unknown>;
}

/** A path segment, decoded; a malformed escape (`%ZZ`) is the caller's mistake, not the server's. */
function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "the path has a malformed escape");
  }
}

function ownerParam(raw: string): Hex {
  const value = segment(raw);
  if (!isAddress(value, { strict: false })) throw new HttpError(400, "the owner is not an address");
  return getAddress(value);
}

function chainParam(raw: unknown, name = "chain"): ChainKey {
  if (typeof raw !== "string" || !(CHAIN_KEYS as readonly string[]).includes(raw)) {
    throw new HttpError(400, `${name} must be one of ${CHAIN_KEYS.join(", ")}`);
  }
  return raw as ChainKey;
}

/** The owner's session on the request, checked against the vault's owner on chain; 401 or 403 when it does not hold. */
async function ownerSession(view: ExecutorView, req: IncomingMessage): Promise<OwnerSession> {
  try {
    return await verifyOwnerSession(req.headers[OWNER_SESSION_HEADER], {
      readOwner: (chain, vault) => view.vaultOwner(chain, vault),
    });
  } catch (error) {
    if (error instanceof OwnerSessionError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

function filterParams(query: string): { chain?: ChainKey; vault?: Hex } {
  const params = new URLSearchParams(query);
  const filter: { chain?: ChainKey; vault?: Hex } = {};
  const chain = params.get("chain");
  if (chain !== null) filter.chain = chainParam(chain);
  const vault = params.get("vault");
  if (vault !== null) {
    if (!isAddress(vault, { strict: false })) throw new HttpError(400, "vault is not an address");
    filter.vault = getAddress(vault);
  }
  return filter;
}

async function route(
  view: ExecutorView,
  req: IncomingMessage,
  res: ServerResponse,
  parts: string[],
  query: string,
): Promise<void> {
  const [root, id, sub] = parts;
  const method = req.method ?? "GET";
  if (root === "agents" && id && !sub && method === "GET") {
    send(res, 200, await view.agentStatus(ownerParam(id)));
    return;
  }
  if (root === "agents" && id && sub === "identity" && parts.length === 3 && method === "POST") {
    const owner = ownerParam(id);
    // Registration spends the agent wallet's gas: only its owner may ask for it.
    const session = await ownerSession(view, req);
    if (!isAddressEqual(session.owner, owner)) {
      throw new HttpError(403, `the session is ${session.owner}'s, not ${owner}'s`);
    }
    const body = await readJson(req);
    const chains = body.chain === undefined ? view.chains() : [chainParam(body.chain)];
    const identities: AgentIdentity[] = [];
    const errors: { chain: ChainKey; error: string }[] = [];
    // One chain after the other: each registration is the same wallet's transaction.
    for (const chain of chains) {
      try {
        identities.push(await view.registerIdentity(chain, owner));
      } catch (error) {
        errors.push({ chain, error: errorText(error) });
      }
    }
    send(res, identities.length === 0 && errors.length > 0 ? 409 : 200, { identities, errors });
    return;
  }
  if (root === "signatures" && !id && method === "GET") {
    send(res, 200, { requests: view.signatureRequests(filterParams(query)) });
    return;
  }
  if (root === "signatures" && id && !sub && (method === "GET" || method === "POST")) {
    const requestId = segment(id);
    if (!view.signatureRequest(requestId)) throw new HttpError(404, `no signature request ${requestId}`);
    if (method === "GET") {
      send(res, 200, view.signatureRequest(requestId));
      return;
    }
    const { signature } = await readJson(req);
    if (typeof signature !== "string" || !isHex(signature) || signature.length !== 132) {
      throw new HttpError(400, "signature must be the 65-byte 0x hex eth_signTypedData_v4 returns");
    }
    try {
      send(res, 200, await view.submitSignature(requestId, signature));
    } catch (error) {
      throw new HttpError(409, errorText(error));
    }
    return;
  }
  if (root === "executions" && !id && method === "GET") {
    send(res, 200, { executions: view.executions(filterParams(query)) });
    return;
  }
  throw new HttpError(404, "not_found");
}

const ROOTS = new Set(["agents", "signatures", "executions"]);

/**
 * Handles the executor's routes. Returns false for any other path. With the executor off they answer 503 and the
 * reason (for example AGENT_WALLET_MNEMONIC not set).
 */
export function handleExecutorRoute(
  view: ExecutorView | null,
  offReason: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: string,
): boolean {
  const parts = path.split("/").filter(Boolean);
  if (!ROOTS.has(parts[0] ?? "")) return false;
  if (!view) {
    send(res, 503, { error: "executor_off", reason: offReason });
    return true;
  }
  route(view, req, res, parts, query).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof HttpError) send(res, error.status, { error: error.message });
    else send(res, 502, { error: errorText(error) });
  });
  return true;
}
