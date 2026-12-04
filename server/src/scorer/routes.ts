/**
 * The scorer's HTTP routes (DES-828), for the scorecard (DES-830) and the signature card (DES-829):
 *
 *   GET  /scorer                          decisions waiting, pending and scored; the chains it serves
 *   GET  /scorer/vault?chain&vault        one vault's ladder: tier, ceiling, the count toward the next step, every
 *                                         decision with its score, and every tier change with who made it
 *   GET  /scorer/raise?chain&vault&tier   the `setTier` transaction the owner signs to raise the tier
 *   POST /scorer/owner-tier               body {"chain","vault","txHash"}: the owner sent a tier change from their
 *                                         wallet; the scorer checks the transaction on chain and logs it. Only a
 *                                         change newer than the scorer's last look at the tier is taken (409 for an
 *                                         older one), so replaying an old hash logs nothing
 *
 * Lowering in chat goes through the council (`POST /chat`, then `Actuators.lowerTier`), never through these routes:
 * they cannot change a tier, only report one the owner already changed on chain.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { CHAIN_KEYS, type ChainKey, type Hex, type Tier } from "@familiar/shared";
import { getAddress, isAddress, isHex } from "viem";
import { errorText, type OwnerTransaction, type TierChangeRecord, type VaultView } from "./scorer.ts";

export interface ScorerView {
  chains(): ChainKey[];
  status(): { vaults: number; waiting: number; pending: number; scored: number };
  vault(chain: ChainKey, vault: Hex): VaultView;
  raiseTransaction(chain: ChainKey, vault: Hex, toTier: Tier): Promise<OwnerTransaction>;
  ownerTierChange(chain: ChainKey, vault: Hex, txHash: Hex): Promise<TierChangeRecord | null>;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY = 4 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value)));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "the body is larger than 4 KiB");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "the body is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError(400, "the body is not an object");
  return body as Record<string, unknown>;
}

function chainParam(raw: unknown): ChainKey {
  if (typeof raw !== "string" || !(CHAIN_KEYS as readonly string[]).includes(raw)) {
    throw new HttpError(400, `chain must be one of ${CHAIN_KEYS.join(", ")}`);
  }
  return raw as ChainKey;
}

function vaultParam(raw: unknown): Hex {
  if (typeof raw !== "string" || !isAddress(raw, { strict: false }))
    throw new HttpError(400, "vault is not an address");
  return getAddress(raw);
}

function served(view: ScorerView, chain: ChainKey): ChainKey {
  if (!view.chains().includes(chain)) throw new HttpError(409, `the scorer is off on ${chain}`);
  return chain;
}

async function route(view: ScorerView, req: IncomingMessage, res: ServerResponse, sub: string, query: string) {
  const method = req.method ?? "GET";
  const params = new URLSearchParams(query);
  if (sub === "" && method === "GET") {
    send(res, 200, { chains: view.chains(), ...view.status() });
    return;
  }
  if (sub === "vault" && method === "GET") {
    send(res, 200, view.vault(chainParam(params.get("chain")), vaultParam(params.get("vault"))));
    return;
  }
  if (sub === "raise" && method === "GET") {
    const chain = served(view, chainParam(params.get("chain")));
    const tier = Number(params.get("tier"));
    if (!Number.isInteger(tier) || tier < 1 || tier > 3) throw new HttpError(400, "tier must be 1, 2 or 3");
    try {
      send(res, 200, await view.raiseTransaction(chain, vaultParam(params.get("vault")), tier as Tier));
    } catch (error) {
      throw new HttpError(409, errorText(error));
    }
    return;
  }
  if (sub === "owner-tier" && method === "POST") {
    const body = await readJson(req);
    const chain = served(view, chainParam(body.chain));
    const vault = vaultParam(body.vault);
    const { txHash } = body;
    if (typeof txHash !== "string" || !isHex(txHash) || txHash.length !== 66) {
      throw new HttpError(400, "txHash must be a 32-byte 0x hex transaction hash");
    }
    let change: TierChangeRecord | null;
    try {
      change = await view.ownerTierChange(chain, vault, txHash);
    } catch (error) {
      throw new HttpError(409, errorText(error));
    }
    send(res, 200, { change });
    return;
  }
  throw new HttpError(404, "not_found");
}

/** Handles /scorer and /scorer/*. Returns false for any other path; 503 with the reason when the scorer is off. */
export function handleScorerRoute(
  view: ScorerView | null,
  offReason: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: string,
): boolean {
  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "scorer" || parts.length > 2) return false;
  if (!view) {
    send(res, 503, { error: "scorer_off", reason: offReason });
    return true;
  }
  route(view, req, res, parts[1] ?? "", query).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof HttpError) send(res, error.status, { error: error.message });
    else send(res, 502, { error: errorText(error) });
  });
  return true;
}
