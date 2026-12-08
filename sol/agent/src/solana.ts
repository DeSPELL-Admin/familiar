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
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getBase58Encoder,
  getSignatureFromTransaction,
  type KeyPairSigner,
  pipe,
  sendAndConfirmTransactionFactory,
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

export interface RpcEndpoints {
  http: string;
  ws: string;
}

/** ws URL for an http RPC URL: same host, the next port (solana-test-validator and most providers). */
export function wsUrlFor(http: string): string {
  const url = new URL(http);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (url.port) url.port = String(Number(url.port) + 1);
  return url.toString();
}

/** Sends each memo as its own transaction, signed and paid for by the agent key, and waits for `confirmed`. */
export function kitMemoWriter(options: { rpc: RpcEndpoints; signer: KeyPairSigner; program?: Address }): MemoWriter {
  const rpc = createSolanaRpc(options.rpc.http);
  const rpcSubscriptions = createSolanaRpcSubscriptions(options.rpc.ws);
  const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
  const programAddress = options.program ?? MEMO_PROGRAM;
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
      await sendAndConfirm(transaction, { commitment: "confirmed" });
      return { signature: getSignatureFromTransaction(transaction) };
    },
  };
}

export { address };
