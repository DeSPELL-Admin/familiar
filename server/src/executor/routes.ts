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
 *   POST /signatures/:id/reject     the owner rejects the request; nothing is sent
 *   GET  /signatures/:id/fit        "Shrink to fit": the largest move the agent may make alone instead (nothing sent)
 *   POST /signatures/:id/fit        body {"to":{"tickLower","tickUpper"}}: the owner takes that move; the agent sends it
 *                                   The three after the signature answer for the owner without their signature, so
 *                                   they need the owner's session for the request's vault: 401 without one, 403 when
 *                                   it is for another vault or chain, or not the request's owner's
 *   GET  /executions?chain&vault    the agent's hand-offs and what became of them
 *   GET  /moves/plan?chain&vault[&tickLower&tickUpper]
 *                                   "Adjust the range": what moving the vault to the owner's range takes (the swap, the
 *                                   tier's answer, the shrunk move when over it); without ticks, the range it has now
 *   POST /moves                     body {"chain","vault","to":{"tickLower","tickUpper"}}: within the tier the agent
 *                                   wallet sends it at once ({"via":"alone","execution"}); over it, it becomes a
 *                                   signature request ({"via":"signature","request"}) answered as above
 *                                   Both only with the owner's session for that vault: 401 without one, 403 otherwise
 *
 * A tier raise from the card is the scorer's (DES-828): GET /scorer/raise, then POST /scorer/owner-tier.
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
  type TickRange,
  verifyOwnerSession,
} from "@familiar/shared";
import { BaseError, getAddress, isAddress, isAddressEqual, isHex } from "viem";
import {
  type AgentStatus,
  type ExecutionRecord,
  errorText,
  type FitPlan,
  type OwnerMovePlan,
  type OwnerMoveResult,
  type SignatureRequestRecord,
} from "./executor.ts";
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
  rejectSignature(id: string): Promise<SignatureRequestRecord>;
  fitPreview(id: string): Promise<{ fit: FitPlan | null; reason: string | null }>;
  sendFit(id: string, to: TickRange): Promise<SignatureRequestRecord>;
  ownerMovePlan(chain: ChainKey, vault: Hex, to: TickRange | null): Promise<OwnerMovePlan>;
  ownerMove(chain: ChainKey, vault: Hex, to: TickRange): Promise<OwnerMoveResult>;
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
  if (vault !== null) filter.vault = vaultParam(vault);
  return filter;
}

function vaultParam(raw: unknown): Hex {
  if (typeof raw !== "string" || !isAddress(raw, { strict: false })) {
    throw new HttpError(400, "vault is not an address");
  }
  return getAddress(raw);
}

/** A range of whole ticks, lower below upper (the executor checks the pool's tick spacing). */
function rangeParam(raw: unknown, name: string): TickRange {
  const range = raw as Partial<TickRange> | null;
  if (
    typeof range !== "object" ||
    range === null ||
    !Number.isInteger(range.tickLower) ||
    !Number.isInteger(range.tickUpper) ||
    (range.tickLower as number) >= (range.tickUpper as number)
  ) {
    throw new HttpError(400, `${name} must be {tickLower, tickUpper}: whole ticks, lower below upper`);
  }
  return { tickLower: range.tickLower as number, tickUpper: range.tickUpper as number };
}

/**
 * The owner's session for this vault on this chain: the owner's own range spends the agent wallet's gas and moves the
 * vault, so only its owner asks for it, or for its plan (which reads the chain).
 */
async function vaultOwner(view: ExecutorView, req: IncomingMessage, chain: ChainKey, vault: Hex): Promise<void> {
  const session = await ownerSession(view, req);
  if (session.chain !== chain || !isAddressEqual(session.vault, vault)) {
    throw new HttpError(403, `the session is for ${session.chain} ${session.vault}, not ${chain} ${vault}`);
  }
}

/** The request id in the path, when the executor knows it. */
function known(view: ExecutorView, raw: string): string {
  const requestId = segment(raw);
  if (!view.signatureRequest(requestId)) throw new HttpError(404, `no signature request ${requestId}`);
  return requestId;
}

/**
 * The owner's session for a signature request's vault (DES-861). Rejecting a request and taking the shrunk move
 * answer for the owner without their signature, and a shrunk move spends the agent wallet's gas: only the owner of the
 * request's vault, on its chain, may do either. Checked before the body is read and before the executor is asked.
 */
async function requestOwner(view: ExecutorView, req: IncomingMessage, requestId: string): Promise<void> {
  const record = view.signatureRequest(requestId);
  if (!record) throw new HttpError(404, `no signature request ${requestId}`);
  const session = await ownerSession(view, req);
  if (session.chain !== record.chain || !isAddressEqual(session.vault, record.vault)) {
    throw new HttpError(
      403,
      `the session is for ${session.chain} ${session.vault}, not this request's ${record.chain} ${record.vault}`,
    );
  }
  // The vault's owner on chain signed the session; the request was made for its owner then.
  if (!isAddressEqual(session.owner, record.owner)) {
    throw new HttpError(403, `the request is ${record.owner}'s, not ${session.owner}'s`);
  }
}

/**
 * The executor's refusal of an answer (not pending, not the owner's, the vault moved, no fresh reference) is a 409 with
 * its reason. A chain or RPC failure on the way (viem's errors) is not a refusal: 502, and the owner may try again.
 */
async function conflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BaseError) throw new HttpError(502, `the chain did not answer: ${errorText(error)}`);
    throw new HttpError(409, errorText(error));
  }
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
    const requestId = known(view, id);
    if (method === "GET") {
      send(res, 200, view.signatureRequest(requestId));
      return;
    }
    const { signature } = await readJson(req);
    if (typeof signature !== "string" || !isHex(signature) || signature.length !== 132) {
      throw new HttpError(400, "signature must be the 65-byte 0x hex eth_signTypedData_v4 returns");
    }
    send(res, 200, await conflict(() => view.submitSignature(requestId, signature)));
    return;
  }
  if (root === "signatures" && id && sub === "reject" && parts.length === 3 && method === "POST") {
    const requestId = known(view, id);
    await requestOwner(view, req, requestId);
    send(res, 200, await conflict(() => view.rejectSignature(requestId)));
    return;
  }
  if (root === "signatures" && id && sub === "fit" && parts.length === 3 && (method === "GET" || method === "POST")) {
    const requestId = known(view, id);
    // The preview too: it reads the chain for up to 30 s, and only the owner's card asks for it.
    await requestOwner(view, req, requestId);
    if (method === "GET") {
      send(res, 200, await conflict(() => view.fitPreview(requestId)));
      return;
    }
    const { to } = await readJson(req);
    const range = to as Partial<TickRange> | null;
    if (
      typeof range !== "object" ||
      range === null ||
      !Number.isInteger(range.tickLower) ||
      !Number.isInteger(range.tickUpper) ||
      (range.tickLower as number) >= (range.tickUpper as number)
    ) {
      throw new HttpError(400, "to must be the range the fit showed: {tickLower, tickUpper}");
    }
    const target = { tickLower: range.tickLower as number, tickUpper: range.tickUpper as number };
    send(res, 200, await conflict(() => view.sendFit(requestId, target)));
    return;
  }
  if (root === "moves" && id === "plan" && !sub && method === "GET") {
    const params = new URLSearchParams(query);
    const chain = chainParam(params.get("chain"));
    const vault = vaultParam(params.get("vault"));
    const lower = params.get("tickLower");
    const upper = params.get("tickUpper");
    // Both edges or neither (the range now); each a whole number as written, so a missing or empty one is not 0.
    const tick = (v: string | null) => (v !== null && /^-?\d{1,7}$/.test(v) ? Number(v) : Number.NaN);
    const to =
      lower === null && upper === null
        ? null
        : rangeParam({ tickLower: tick(lower), tickUpper: tick(upper) }, "tickLower and tickUpper");
    await vaultOwner(view, req, chain, vault);
    send(res, 200, await conflict(() => view.ownerMovePlan(chain, vault, to)));
    return;
  }
  if (root === "moves" && !id && method === "POST") {
    // The body names the vault (16 KiB at most); its owner's session is checked before the executor reads the chain.
    const body = await readJson(req);
    const chain = chainParam(body.chain);
    const vault = vaultParam(body.vault);
    const to = rangeParam(body.to, "to");
    await vaultOwner(view, req, chain, vault);
    send(res, 200, await conflict(() => view.ownerMove(chain, vault, to)));
    return;
  }
  if (root === "executions" && !id && method === "GET") {
    send(res, 200, { executions: view.executions(filterParams(query)) });
    return;
  }
  throw new HttpError(404, "not_found");
}

const ROOTS = new Set(["agents", "signatures", "executions", "moves"]);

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
