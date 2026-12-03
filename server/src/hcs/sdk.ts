/**
 * The Hedera SDK side of the HCS log: a testnet client with our account as operator, topic creation, and chunked
 * message submission (`TopicMessageSubmitTransaction` splits a message into 1024-byte chunks; `executeAll` sends one
 * transaction per chunk, each with `chunkInfo` = first transaction id, number, total).
 */
import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import type { Submitted, TopicSubmitter } from "./log.ts";

export interface OperatorSettings {
  /** `0.0.x`. Our account pays for and signs every HCS transaction. */
  accountId: string;
  /** ECDSA (secp256k1) private key, hex. Comes from the environment only; never logged. */
  privateKey: string;
}

/** A testnet client. Familiar runs on Hedera testnet only; there is no mainnet switch on purpose. */
export function testnetClient(operator: OperatorSettings): Client {
  const key = PrivateKey.fromStringECDSA(operator.privateKey.trim().replace(/^0x/i, ""));
  return Client.forTestnet().setOperator(AccountId.fromString(operator.accountId), key);
}

/**
 * Creates the topic. The submit key is the operator's public key, so only our account can write to it; there is no
 * admin key, so nobody can change or delete it later.
 */
export async function createTopic(client: Client, memo: string): Promise<{ topicId: string; transactionId: string }> {
  const operatorKey = client.operatorPublicKey;
  if (!operatorKey) throw new Error("the client has no operator key");
  const response = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(operatorKey).execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.topicId) throw new Error("topic create receipt has no topic id");
  return { topicId: receipt.topicId.toString(), transactionId: response.transactionId.toString() };
}

export class SdkTopicSubmitter implements TopicSubmitter {
  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  async submit(topicId: string, message: Uint8Array, maxChunks: number): Promise<Submitted> {
    const tx = new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).setMaxChunks(maxChunks);
    const responses = await tx.executeAll(this.#client);
    // getReceipt throws unless the chunk's status is SUCCESS, so a resolved submit means every chunk is on the topic.
    const receipts = await Promise.all(responses.map((response) => response.getReceipt(this.#client)));
    const first = responses[0];
    if (!first) throw new Error("the SDK sent no transaction");
    return {
      transactionId: first.transactionId.toString(),
      sequenceNumbers: receipts.map((receipt) => Number(receipt.topicSequenceNumber)),
    };
  }
}
