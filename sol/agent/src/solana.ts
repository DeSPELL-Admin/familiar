/**
 * Solana RPC parts built on @solana/kit: the agent key and the Memo writer. The agent key pays fees and signs the
 * agent's own instructions; the vault program decides what it may do (inside the tier, never withdraw).
 */

import {
  type Address,
  address,
  appendTransactionMessageInstruction,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { getAddMemoInstruction, LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from "@solana-program/memo";
import type { MemoWriter } from "./ports.ts";

/**
 * The SPL Memo program the log writes to. v3 (MemoSq4…) is on devnet, mainnet and in solana-test-validator's genesis;
 * the newer v4 address is not on every cluster yet.
 */
export const MEMO_PROGRAM: Address = LEGACY_MEMO_PROGRAM_ADDRESS_V3;

/** The agent key from a base58 64-byte secret (the format `solana-keygen` prints and Phantom exports). */
export async function agentSigner(base58Secret: string): Promise<KeyPairSigner> {
  const bytes = getBase58Encoder().encode(base58Secret.trim());
  if (bytes.length !== 64) throw new Error(`the agent key must be 64 bytes in base58, got ${bytes.length}`);
  return createKeyPairSignerFromBytes(bytes);
}

/** Solana mainnet-beta's genesis hash: an RPC that answers with it is refused, whatever its URL says. */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Throws when the RPC is mainnet. The agent only writes to devnet or a local validator. */
export async function assertNotMainnet(http: string): Promise<string> {
  const genesis = await createSolanaRpc(http).getGenesisHash().send();
  if (genesis === MAINNET_GENESIS_HASH) throw new Error("the RPC is Solana mainnet: the agent never writes there");
  return genesis;
}

/**
 * Sent, but whether it landed is not known: the confirmation could not be read (an RPC error, a bad answer, no answer
 * in time). The memo keeps the signature, so it can be looked up, and is marked unconfirmed. It is never sent again:
 * a second send could put the same record on chain twice.
 */
export class MemoUnconfirmedError extends Error {
  readonly signature: string;
  constructor(signature: string, why: string) {
    super(`memo ${signature} sent, confirmation unknown: ${why}`);
    this.name = "MemoUnconfirmedError";
    this.signature = signature;
  }
}

/** The two reads confirmation needs, so the tests can answer them. */
export interface ConfirmRpc {
  status(signature: string): Promise<{ err: unknown; confirmationStatus: string | null } | null>;
  blockhashValid(blockhash: string): Promise<boolean>;
}

/**
 * Waits for `confirmed` by asking over HTTP (getSignatureStatuses), not over a websocket subscription: a bad frame on
 * devnet's websocket threw inside @solana/kit's subscription and took the whole agent down. Every failure here is a
 * thrown error the Memo log catches.
 *   confirmed → returns; failed on chain or the blockhash expired unseen → Error (no memo on chain);
 *   a read that fails or no answer in time → MemoUnconfirmedError (sent, not known).
 */
export async function confirmMemo(
  rpc: ConfirmRpc,
  signature: string,
  blockhash: string,
  options: { timeoutMs?: number; pollMs?: number; now?: () => number } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? 60_000);
  const landed = (s: { err: unknown; confirmationStatus: string | null } | null) =>
    s !== null && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized");
  for (;;) {
    let status: Awaited<ReturnType<ConfirmRpc["status"]>>;
    let valid: boolean;
    try {
      status = await rpc.status(signature);
      if (status?.err) throw new Error(`memo ${signature} failed on chain: ${stringify(status.err)}`);
      if (landed(status)) return;
      valid = await rpc.blockhashValid(blockhash);
      if (!valid) {
        const last = await rpc.status(signature);
        if (last?.err) throw new Error(`memo ${signature} failed on chain: ${stringify(last.err)}`);
        if (landed(last)) return;
        // Seen but not yet confirmed (or a lagging node saw it earlier): it may still land, so keep the signature.
        if (last !== null || status !== null)
          throw new MemoUnconfirmedError(signature, "seen, not confirmed when its blockhash expired");
      }
    } catch (error) {
      if (error instanceof MemoUnconfirmedError) throw error;
      if (error instanceof Error && error.message.startsWith(`memo ${signature} failed`)) throw error;
      throw new MemoUnconfirmedError(signature, error instanceof Error ? error.message : String(error));
    }
    if (!valid) throw new Error(`memo ${signature} expired before it landed`);
    if (now() > deadline) throw new MemoUnconfirmedError(signature, "no confirmation in time");
    await new Promise((r) => setTimeout(r, options.pollMs ?? 500));
  }
}

/** Sends each memo as its own transaction, signed and paid for by the agent key, and waits for `confirmed`. */
export function kitMemoWriter(options: { rpc: string; signer: KeyPairSigner; program?: Address }): MemoWriter {
  const rpc = createSolanaRpc(options.rpc);
  const programAddress = options.program ?? MEMO_PROGRAM;
  const confirmRpc: ConfirmRpc = {
    async status(signature) {
      const { value } = await rpc.getSignatureStatuses([signature as never]).send();
      const s = value[0];
      return s ? { err: s.err, confirmationStatus: s.confirmationStatus ?? null } : null;
    },
    async blockhashValid(blockhash) {
      return (await rpc.isBlockhashValid(blockhash as never, { commitment: "confirmed" }).send()).value;
    },
  };
  return {
    async write(text) {
      const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(options.signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) =>
          appendTransactionMessageInstruction(
            getAddMemoInstruction({ memo: text, signers: [options.signer] }, { programAddress }),
            m,
          ),
      );
      const transaction = await signTransactionMessageWithSigners(message);
      assertIsTransactionWithBlockhashLifetime(transaction);
      const signature = getSignatureFromTransaction(transaction);
      // A send that throws may still have reached the leader: from here on the signature is kept.
      try {
        await rpc
          .sendTransaction(getBase64EncodedWireTransaction(transaction), {
            encoding: "base64",
            preflightCommitment: "confirmed",
          })
          .send();
      } catch (error) {
        // The RPC answered with an error (the preflight simulation failed, the fee payer is empty, a bad blockhash):
        // the transaction was refused, not sent. Anything else (no answer, a bad answer) may have reached the leader.
        if (refused(error)) throw error;
        throw new MemoUnconfirmedError(signature, error instanceof Error ? error.message : String(error));
      }
      await confirmMemo(confirmRpc, signature, blockhash.blockhash);
      return { signature };
    },
  };
}

/** JSON with bigints as text: kit decodes a transaction error's numbers (InstructionError's index) as bigint. */
function stringify(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

/** A JSON-RPC error answer (codes -32768 to -32000): the node read the request and refused it. */
export function refused(error: unknown): boolean {
  if (!isSolanaError(error)) return false;
  const code = (error.context as { __code?: unknown }).__code;
  return typeof code === "number" && code <= -32000 && code >= -32768;
}

export { address };
