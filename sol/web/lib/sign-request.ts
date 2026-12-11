import { errorFromLogs } from "@familiar/sol-program";
import { type Connection, type PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { SignatureRequest } from "./api-types.ts";
import { explorerTx, VaultTxError } from "./devnet-vault-client.ts";
import { ownerPost } from "./owner-sign.ts";

/**
 * Answering one of the agent's signature requests with a real devnet transaction. The agent builds the transaction
 * (fee payer = owner, a recent blockhash, and for a range move a new position's mint key already signed), so the page asks
 * the agent to build it again right before signing (POST /signatures/<id>/tx): the blockhash it carries runs out in about a minute, and the page can't replace
 * it without breaking the mint key's signature. Phantom signs without sending (keeping that signature), the page sends
 * it, then tells the agent through the owner-checked proxy.
 */

export interface RequestSigner {
  connection: Connection;
  owner: PublicKey;
  signTransaction: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
  fetchImpl?: typeof fetch;
  /** Called with the rebuilt request before Phantom opens (the card counts down its `transactionExpiresAt`). */
  onFresh?: (request: SignatureRequest) => void;
  /** The clock, for tests. */
  now?: () => number;
}

export type SignOutcome =
  | { status: "signed"; signature: string; request: SignatureRequest | null }
  /** The owner pressed Cancel in Phantom: nothing was sent and the request stays open. */
  | { status: "cancelled" };

/** The request's transaction, checked to be the owner's to pay for and sign. */
export function requestTransaction(request: SignatureRequest, owner: PublicKey): VersionedTransaction {
  if (!request.transaction) throw new VaultTxError("The agent hasn’t built this transaction yet.", null);
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(request.transaction, "base64"));
  } catch {
    throw new VaultTxError("The agent’s transaction couldn’t be read.", null);
  }
  const payer = tx.message.staticAccountKeys[0];
  if (!payer?.equals(owner)) throw new VaultTxError("This transaction isn’t for the connected wallet.", null);
  return tx;
}

/** Phantom and the adapter report a user's Cancel this way. */
export function isCancel(error: unknown): boolean {
  const e = error as { name?: string; message?: string; error?: { code?: number } } | null;
  if (!e) return false;
  return e.error?.code === 4001 || /reject|cancel|declin/i.test(e.message ?? "");
}

function logsOf(error: unknown): string[] {
  const o = error as { logs?: unknown; transactionLogs?: unknown } | null;
  for (const logs of [o?.logs, o?.transactionLogs]) if (Array.isArray(logs)) return logs.map(String);
  return [];
}

async function confirmed(connection: Connection, signature: string, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status?.err) {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const program = errorFromLogs(tx?.meta?.logMessages ?? []);
      throw new VaultTxError(program ? `familiar_vault · ${program}` : JSON.stringify(status.err), program);
    }
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new VaultTxError(
    "Devnet didn’t confirm the transaction in time; check the explorer before trying again.",
    null,
  );
}

/**
 * Asks the agent to build the request's transaction again (POST /signatures/<id>/tx through the proxy): a fresh
 * blockhash, and `transactionExpiresAt` for about when it runs out. Errors are worded for the card.
 */
export async function freshRequest(id: string, fetchImpl: typeof fetch = fetch): Promise<SignatureRequest> {
  let res: Response;
  try {
    res = await fetchImpl(`/api/agent/signatures/${encodeURIComponent(id)}/tx`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: "{}",
    });
  } catch {
    throw new VaultTxError("The agent can’t be reached, so there is no transaction to sign.", null);
  }
  if (res.ok) return (await res.json()) as SignatureRequest;
  const body = (await res.json().catch(() => ({}))) as { error?: unknown; reason?: unknown };
  // The proxy's own 502 (agent down or slow) has error "agent_unavailable"; the agent's 502 has its reason in `error`.
  const proxyDown = body.error === "agent_unavailable";
  const why = typeof body.error === "string" ? body.error : "";
  if (res.status === 404) throw new VaultTxError("The agent no longer has this request.", null);
  if (res.status === 409)
    throw new VaultTxError(`Nothing to sign: ${why || "this request is already answered"}.`, null);
  if (res.status === 429)
    throw new VaultTxError("A fresh transaction was just built; try again in a few seconds.", null);
  if (res.status === 502 && why && !proxyDown)
    throw new VaultTxError(
      `The agent couldn’t build the transaction: ${why.replace(/^the owner's transaction could not be built: /i, "")}`,
      null,
    );
  throw new VaultTxError("The agent can’t be reached, so there is no transaction to sign.", null);
}

/** True once `transactionExpiresAt` has passed (with a few seconds' margin for the send). */
export function expired(request: SignatureRequest, now: number = Date.now(), marginMs = 5_000): boolean {
  const at = request.transactionExpiresAt ? Date.parse(request.transactionExpiresAt) : Number.NaN;
  return Number.isFinite(at) && now + marginMs >= at;
}

/** Thrown when Phantom took so long that the transaction ran out before it could be sent. */
export const EXPIRED_TEXT =
  "The transaction ran out while it waited in Phantom. Nothing was sent; sign again for a fresh one.";

export async function signRequest(id: string, s: RequestSigner): Promise<SignOutcome> {
  const path = `/signatures/${encodeURIComponent(id)}`;
  const fresh = await freshRequest(id, s.fetchImpl);
  if (fresh.status !== "pending") throw new VaultTxError(`This request is already ${fresh.status}.`, null);
  const tx = requestTransaction(fresh, s.owner);
  s.onFresh?.(fresh);

  let signed: VersionedTransaction;
  try {
    signed = await s.signTransaction(tx);
  } catch (error) {
    if (isCancel(error)) return { status: "cancelled" };
    throw error;
  }

  if (expired(fresh, s.now?.())) throw new VaultTxError(EXPIRED_TEXT, null);
  let signature: string;
  try {
    signature = await s.connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  } catch (error) {
    const program = errorFromLogs(logsOf(error));
    const message = error instanceof Error ? error.message : String(error);
    if (!program && /blockhash not found|block height exceeded/i.test(message))
      throw new VaultTxError(EXPIRED_TEXT, null);
    throw new VaultTxError(program ? `familiar_vault · ${program}` : message, program);
  }
  await confirmed(s.connection, signature);

  const res = await ownerPost(path, { status: "signed", signature }, s.owner.toBase58(), s.signMessage, s.fetchImpl);
  return { status: "signed", signature, request: res.ok ? ((await res.json()) as SignatureRequest) : null };
}

/** Approves a paper hedge request: there is no transaction, the agent records the new short (owner-checked). */
export async function approvePaper(
  id: string,
  owner: PublicKey,
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
  fetchImpl?: typeof fetch,
): Promise<SignatureRequest> {
  const res = await ownerPost(
    `/signatures/${encodeURIComponent(id)}`,
    { status: "signed" },
    owner.toBase58(),
    signMessage,
    fetchImpl,
  );
  if (!res.ok) throw new VaultTxError(`The agent didn’t take the answer (${res.status}).`, null);
  return (await res.json()) as SignatureRequest;
}

/** Turns the request down: nothing is sent on chain, the agent records it (owner-checked). */
export async function rejectRequest(
  id: string,
  owner: PublicKey,
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
  fetchImpl?: typeof fetch,
): Promise<SignatureRequest> {
  const res = await ownerPost(
    `/signatures/${encodeURIComponent(id)}`,
    { status: "rejected" },
    owner.toBase58(),
    signMessage,
    fetchImpl,
  );
  if (!res.ok) throw new VaultTxError(`The agent didn’t take the answer (${res.status}).`, null);
  return (await res.json()) as SignatureRequest;
}

/** A time as the vault screen shows it: "Dec 9, 12:45 AM". */
export const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * What became of a line's signature request. The meeting's lines are its own record (hashed into its Memo, never
 * changed), so "needs signature" stays; the owner's answer lives on the request.
 */
export function requestText(r: SignatureRequest | undefined): string | null {
  if (!r) return null;
  const at = r.signedAt ? ` ${when(r.signedAt)}` : "";
  if (r.status === "signed") return `signed${at}`;
  if (r.status === "rejected") return `turned down${at}`;
  if (r.status === "expired") return "expired unsigned";
  return "waiting for your signature";
}

/** A line the vault screen shows once the owner's answer went through. */
export interface AnswerNote {
  text: string;
  /** The sent transaction, as a short link (DES-1037: its URL in the text has no spaces, so it ran out of the card). */
  link?: { url: string; label: string };
}

/** The line for a signed request: sent, with its transaction on Solana Explorer. */
export function signedNote(signature: string, endpoint: string): AnswerNote {
  return {
    text: "Signed and sent on devnet.",
    link: {
      url: explorerTx(signature, endpoint),
      label: `${signature.slice(0, 4)}…${signature.slice(-4)} on Solana Explorer`,
    },
  };
}
