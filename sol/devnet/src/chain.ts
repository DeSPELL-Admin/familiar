import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getBase58Encoder,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Rpc,
  type RpcSubscriptions,
  type SolanaRpcApi,
  type SolanaRpcSubscriptionsApi,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { type Cluster, LOCAL_LEDGER_DIR } from "./cluster.ts";

export interface Chain {
  cluster: Cluster;
  rpc: Rpc<SolanaRpcApi>;
  rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>;
}

export function connect(cluster: Cluster): Chain {
  return {
    cluster,
    rpc: createSolanaRpc(cluster.rpcUrl),
    rpcSubscriptions: createSolanaRpcSubscriptions(cluster.wsUrl),
  };
}

/** The throwaway local key: 32 random bytes kept next to the local ledger, never used anywhere else. */
export const LOCAL_KEY_PATH = join(LOCAL_LEDGER_DIR, "familiar-local-key.json");

/**
 * The signer that pays for and owns everything this package creates.
 * - localnet: a throwaway key made on first use and kept in the ledger folder (airdropped by the caller).
 * - devnet: the team key from the environment, `SOLANA_PRIVATE_KEY` or `CAPTURE_SOLANA_PRIVATE_KEY`
 *   (base58, 64 bytes), passed with `node --env-file=...`. Its value is never printed.
 */
export async function loadSigner(cluster: Cluster, env: NodeJS.ProcessEnv = process.env): Promise<KeyPairSigner> {
  if (cluster.name === "localnet") {
    if (!existsSync(LOCAL_KEY_PATH)) {
      mkdirSync(dirname(LOCAL_KEY_PATH), { recursive: true });
      const seed = crypto.getRandomValues(new Uint8Array(32));
      writeFileSync(LOCAL_KEY_PATH, JSON.stringify([...seed]), { mode: 0o600 });
    }
    const seed = Uint8Array.from(JSON.parse(readFileSync(LOCAL_KEY_PATH, "utf8")) as number[]);
    return createKeyPairSignerFromPrivateKeyBytes(seed);
  }
  const encoded = env.SOLANA_PRIVATE_KEY || env.CAPTURE_SOLANA_PRIVATE_KEY;
  if (!encoded)
    throw new Error("devnet needs SOLANA_PRIVATE_KEY or CAPTURE_SOLANA_PRIVATE_KEY (pass it with --env-file)");
  const bytes = getBase58Encoder().encode(encoded.trim());
  if (bytes.length !== 64) throw new Error(`The devnet key must be 64 bytes in base58, got ${bytes.length}`);
  return createKeyPairSignerFromBytes(bytes);
}

/** Signs with the fee payer and every signer the instructions carry, sends and waits for confirmation. */
export async function sendInstructions(
  chain: Chain,
  feePayer: KeyPairSigner,
  instructions: readonly Instruction[],
): Promise<string> {
  const { value: latestBlockhash } = await chain.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await signTransactionMessageWithSigners(message);
  const sendAndConfirm = sendAndConfirmTransactionFactory({
    rpc: chain.rpc,
    rpcSubscriptions: chain.rpcSubscriptions,
  });
  // The factory's input type wants proof of a blockhash lifetime; the message above always has one.
  await sendAndConfirm(signed as Parameters<typeof sendAndConfirm>[0], { commitment: "confirmed" });
  return getSignatureFromTransaction(signed);
}

/** An error message with the cause chain and, for a failed simulation, the program logs. */
export function describeError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    parts.push(current instanceof Error ? current.message : String(current));
    const context = (current as { context?: { logs?: unknown } }).context;
    if (Array.isArray(context?.logs)) parts.push(`logs:\n  ${context.logs.slice(-12).join("\n  ")}`);
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(" <- ");
}

/** A Solana Explorer link for a transaction or account on this cluster. */
export function explorerLink(cluster: Cluster, kind: "tx" | "address", id: string): string {
  const query =
    cluster.name === "devnet" ? "?cluster=devnet" : `?cluster=custom&customUrl=${encodeURIComponent(cluster.rpcUrl)}`;
  return `https://explorer.solana.com/${kind}/${id}${query}`;
}
