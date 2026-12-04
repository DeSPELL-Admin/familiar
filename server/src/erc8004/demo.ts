/**
 * ERC-8004 identity and reputation on a testnet, one step per run (DES-831 feature test):
 *
 *   ... demo.ts fund     <chain> <owner> <amount>   scorer sends gas (ETH / HBAR) to the owner's agent wallet
 *   ... demo.ts register <chain> <owner>            the owner's agent wallet registers its identity
 *   ... demo.ts feedback <chain> <agentId> <lumen|nyx|kit> <vault> <value> <decimals> <topicId> <sequence> <snapshotHash>
 *   ... demo.ts show     <chain> <agentId>          the scorer's feedback entries for that agent
 *
 * Run with the agent wallets' mnemonic (AGENT_WALLET_MNEMONIC) for fund/register and the scorer key for fund/feedback:
 * SCORER_PRIVATE_KEY, or DEPLOYER_PRIVATE_KEY as scripts/with-key.mjs hands over the team's injected testnet key
 * (the scorer is the deployer account by default, as for the vault factory):
 *
 *   node --env-file=<agent wallet env file> --env-file=<team key file> scripts/with-key.mjs -- \
 *     node server/src/erc8004/demo.ts feedback hedera-testnet 207 lumen 0x... 8700 2 0.0.11718992 33 0x...
 *
 * "register" skips the executor's vault check (POST /agents/:owner/identity registers only owners with a vault) so the
 * registries can be shown before a vault exists; the identity is the same one the executor finds later. Prints
 * addresses, records and links only, never a key.
 */
import { AGENT_NAMES, type AgentName, CHAIN_KEYS, type ChainKey, type Hex } from "@familiar/shared";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  getAddress,
  isAddress,
  parseEther,
  parseEventLogs,
} from "viem";
import { type LocalAccount, privateKeyToAccount } from "viem/accounts";
import { txUrl } from "../executor/executor.ts";
import { agentRegistrationUri } from "../executor/identity.ts";
import { agentWalletsFromEnv } from "../executor/wallets.ts";
import { reputationChainsFromEnv } from "./config.ts";
import { IDENTITY_ABI, REGISTERED_EVENT, REPUTATION_ABI } from "./registries.ts";
import { DEFAULT_MIRROR_NODE_URL, ReputationWriter, registryUrl } from "./reputation.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const json = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2);

function scorerAccount(): LocalAccount {
  const key = process.env.SCORER_PRIVATE_KEY?.trim() || process.env.DEPLOYER_PRIVATE_KEY?.trim();
  if (!key) fail("set SCORER_PRIVATE_KEY, or run through scripts/with-key.mjs (DEPLOYER_PRIVATE_KEY)");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("the scorer key must be 32 bytes of 0x-prefixed hex");
  return privateKeyToAccount(key as Hex);
}

function agentWallets() {
  const wallets = agentWalletsFromEnv();
  if (!wallets) fail("AGENT_WALLET_MNEMONIC is not set");
  return wallets;
}

function address(raw: string | undefined, what: string): Hex {
  if (!raw || !isAddress(raw, { strict: false })) fail(`${what} must be an address`);
  return getAddress(raw);
}

const [command, chainArg, ...rest] = process.argv.slice(2);
if (!command || !chainArg) fail("usage: demo.ts fund|register|feedback|show <chain> ...");
if (!(CHAIN_KEYS as readonly string[]).includes(chainArg)) fail(`chain must be one of ${CHAIN_KEYS.join(", ")}`);
const chain = chainArg as ChainKey;
const { chains, off } = reputationChainsFromEnv();
const link = chains[chain];
if (!link) fail(`ERC-8004 is off on ${chain}: ${off.find((o) => o.chain === chain)?.reason}`);
const client = createPublicClient({ chain: link.chain, transport: link.transport });
const send = async (account: LocalAccount, request: { to: Hex; data?: Hex; value?: bigint }) => {
  const wallet = createWalletClient({ account, chain: link.chain, transport: link.transport });
  const hash = await wallet.sendTransaction({ account, chain: link.chain, ...request });
  console.log(`sent ${txUrl(chain, hash)}`);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") fail(`reverted: ${txUrl(chain, hash)}`);
  return { hash, receipt };
};

if (command === "fund") {
  const owner = address(rest[0], "owner");
  if (!rest[1]) fail("usage: demo.ts fund <chain> <owner> <amount>");
  const agent = agentWallets().of(owner);
  const scorer = scorerAccount();
  const { hash } = await send(scorer, { to: agent.address, value: parseEther(rest[1]) });
  const balance = await client.getBalance({ address: agent.address });
  console.log(json({ from: scorer.address, agentWallet: agent.address, txHash: hash, link: txUrl(chain, hash) }));
  console.log(`agent wallet balance: ${formatEther(balance)}`);
  process.exit(0);
}

if (command === "register") {
  const owner = address(rest[0], "owner");
  const wallets = agentWallets();
  const agent = wallets.of(owner);
  const held = await client.readContract({
    address: link.registries.identity,
    abi: IDENTITY_ABI,
    functionName: "balanceOf",
    args: [agent.address],
  });
  if (held > 0n) fail(`${agent.address} already holds an identity on ${chain}; nothing sent`);
  const data = encodeFunctionData({
    abi: IDENTITY_ABI,
    functionName: "register",
    args: [agentRegistrationUri(agent.address)],
  });
  const { hash, receipt } = await send(wallets.signer(owner), { to: link.registries.identity, data });
  const [registered] = parseEventLogs({ abi: [REGISTERED_EVENT], logs: receipt.logs, eventName: "Registered" });
  console.log(
    json({
      chain,
      owner,
      agentWallet: agent.address,
      identityRegistry: link.registries.identity,
      agentId: registered?.args.agentId,
      txHash: hash,
      link: txUrl(chain, hash),
      registry: registryUrl(chain, link.registries.identity),
    }),
  );
  process.exit(0);
}

if (command === "feedback") {
  const [agentId, agentArg, vault, value, decimals, topicId, sequence, snapshotHash] = rest;
  if (!snapshotHash)
    fail(
      "usage: demo.ts feedback <chain> <agentId> <agent> <vault> <value> <decimals> <topicId> <sequence> <snapshotHash>",
    );
  if (!(AGENT_NAMES as readonly string[]).includes(agentArg as string))
    fail(`agent must be one of ${AGENT_NAMES.join(", ")}`);
  const scorer = new ReputationWriter({
    scorer: scorerAccount(),
    chains,
    mirrorNodeUrl: process.env.HEDERA_MIRROR_NODE_URL?.trim() || DEFAULT_MIRROR_NODE_URL,
  });
  const receipt = await scorer.give({
    chain,
    agentId: agentId as string,
    agent: agentArg as AgentName,
    vault: address(vault, "vault"),
    value: value as string,
    decimals: Number(decimals),
    record: { topicId: topicId as string, sequenceNumber: Number(sequence) },
    snapshotHash: snapshotHash as Hex,
  });
  console.log(json({ ...receipt, registry: registryUrl(chain, receipt.reputationRegistry) }));
  process.exit(0);
}

if (command === "show") {
  if (!/^\d+$/.test(rest[0] ?? "")) fail("usage: demo.ts show <chain> <agentId>");
  const agentId = BigInt(rest[0] as string);
  const scorer = scorerAccount().address;
  const owner = await client.readContract({
    address: link.registries.identity,
    abi: IDENTITY_ABI,
    functionName: "ownerOf",
    args: [agentId],
  });
  const last = await client.readContract({
    address: link.registries.reputation,
    abi: REPUTATION_ABI,
    functionName: "getLastIndex",
    args: [agentId, scorer],
  });
  const entries = [];
  for (let i = 1n; i <= last; i++) {
    const [value, valueDecimals, tag1, tag2, isRevoked] = await client.readContract({
      address: link.registries.reputation,
      abi: REPUTATION_ABI,
      functionName: "readFeedback",
      args: [agentId, scorer, i],
    });
    entries.push({ index: i, value, valueDecimals, tag1, tag2, isRevoked });
  }
  console.log(json({ chain, agentId, owner, scorer, registries: link.registries, entries }));
  process.exit(0);
}

fail(`unknown command ${command}`);
