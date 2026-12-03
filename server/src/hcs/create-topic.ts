/**
 * Creates the Familiar HCS topic on Hedera testnet (one topic for both chains' decisions and tier changes). Run once,
 * then put the printed id in HEDERA_TOPIC_ID. The key comes from scripts/with-key.mjs (never an argument):
 *
 *   HEDERA_ACCOUNT_ID=0.0.x node --env-file=<team key file> scripts/with-key.mjs -- \
 *     node server/src/hcs/create-topic.ts
 */
import { HCS_PROTOCOL, hashscanTopicUrl } from "@familiar/shared";
import { createTopic, testnetClient } from "./sdk.ts";

const accountId = process.env.HEDERA_ACCOUNT_ID?.trim();
const privateKey = process.env.HEDERA_OPERATOR_KEY?.trim() || process.env.DEPLOYER_PRIVATE_KEY?.trim();
if (!accountId || !privateKey) {
  console.error("create-topic: set HEDERA_ACCOUNT_ID and pass the key through scripts/with-key.mjs");
  process.exit(2);
}
const client = testnetClient({ accountId, privateKey });
try {
  const memo = `Familiar agent council: decisions and tier changes (${HCS_PROTOCOL})`;
  const { topicId, transactionId } = await createTopic(client, memo);
  console.log(`topic ${topicId} created by ${transactionId}`);
  console.log(`HEDERA_TOPIC_ID=${topicId}`);
  console.log(hashscanTopicUrl(topicId));
} finally {
  client.close();
}
