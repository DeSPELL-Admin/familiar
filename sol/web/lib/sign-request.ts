import { errorFromLogs } from "@familiar/sol-program";
import { type Connection, type PublicKey, VersionedTransaction } from "@solana/web3.js";
import { getAgent } from "./agent-api.ts";
import type { SignatureRequest } from "./api-types.ts";
import { VaultTxError } from "./devnet-vault-client.ts";
import { ownerPost } from "./owner-sign.ts";

/**
 * Answering one of the agent's signature requests with a real devnet transaction. The agent builds the transaction
 * (fee payer = owner, a recent blockhash, and for a range move a new position's mint key already signed), so it is
 * fetched again right before signing: the blockhash it carries runs out in about a minute, and the page can't replace
 * it without breaking the mint key's signature. Phantom signs without sending (keeping that signature), the page sends
 * it, then tells the agent through the owner-checked proxy.
 */

export interface RequestSigner {
  connection: Connection;
  owner: PublicKey;
  signTransaction: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
  fetchImpl?: typeof fetch;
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

export async function signRequest(id: string, s: RequestSigner): Promise<SignOutcome> {
  const path = `/signatures/${encodeURIComponent(id)}`;
  const fresh = await getAgent<SignatureRequest>(path, s.fetchImpl);
  if (fresh.state !== "ok")
    throw new VaultTxError("The agent can’t be reached, so there is no transaction to sign.", null);
  if (fresh.data.status !== "pending") throw new VaultTxError(`This request is already ${fresh.data.status}.`, null);
  const tx = requestTransaction(fresh.data, s.owner);

  let signed: VersionedTransaction;
  try {
    signed = await s.signTransaction(tx);
  } catch (error) {
    if (isCancel(error)) return { status: "cancelled" };
    throw error;
  }

  let signature: string;
  try {
    signature = await s.connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  } catch (error) {
    const program = errorFromLogs(logsOf(error));
    const message = error instanceof Error ? error.message : String(error);
    throw new VaultTxError(program ? `familiar_vault · ${program}` : message, program);
  }
  await confirmed(s.connection, signature);

  const res = await ownerPost(path, { status: "signed", signature }, s.owner.toBase58(), s.signMessage, s.fetchImpl);
  return { status: "signed", signature, request: res.ok ? ((await res.json()) as SignatureRequest) : null };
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
