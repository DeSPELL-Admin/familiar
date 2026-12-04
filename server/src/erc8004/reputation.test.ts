import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { loadExecutorSettings } from "../executor/config.ts";
import { loadReputationSettings } from "./config.ts";
import { OFFICIAL_REGISTRIES, registriesFromEnv, UNICHAIN_SEPOLIA_REGISTRIES } from "./registries.ts";
import { feedbackArgs, hcsMessageUri, ReputationWriter, registryUrl, type ScoreFeedback } from "./reputation.ts";

const SCORE: ScoreFeedback = {
  chain: "hedera-testnet",
  agentId: "207",
  agent: "lumen",
  vault: "0x000000000000000000000000000000000000fa01",
  value: "8700",
  decimals: 2,
  record: { topicId: "0.0.11718992", sequenceNumber: 33 },
  snapshotHash: "0x8ED7B83615A035712A9DE247FAB6C88508BF59B2F8DAC9C4AAF15E7FDCDD19E4",
};

test("a score becomes giveFeedback arguments: agent tag, vault, HCS message URL, snapshot hash", () => {
  assert.deepEqual(feedbackArgs(SCORE), [
    207n,
    8700n,
    2,
    "Lumen",
    "0x000000000000000000000000000000000000FA01",
    "",
    "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/33",
    "0x8ed7b83615a035712a9de247fab6c88508bf59b2f8dac9c4aaf15e7fdcdd19e4",
  ]);
  assert.equal(feedbackArgs({ ...SCORE, agent: "nyx", value: -5n, decimals: 0 })[3], "Nyx");
  assert.equal(feedbackArgs({ ...SCORE, agent: "kit", agentId: "0" })[0], 0n, "agent ids start at 0");
});

test("scores the registry would refuse are refused before sending", () => {
  assert.throws(() => feedbackArgs({ ...SCORE, decimals: 19 }), /decimals/);
  assert.throws(() => feedbackArgs({ ...SCORE, value: (10n ** 38n + 1n).toString() }), /range/);
  assert.throws(() => feedbackArgs({ ...SCORE, value: "87.5" }), /not an integer/);
  assert.throws(() => feedbackArgs({ ...SCORE, agentId: "-1" }), /whole number/);
  assert.throws(() => feedbackArgs({ ...SCORE, agent: "ghost" as never }), /not an agent/);
  assert.throws(() => feedbackArgs({ ...SCORE, vault: "0x1234" }), /vault/);
  assert.throws(() => feedbackArgs({ ...SCORE, snapshotHash: "0x1234" }), /snapshot hash/);
  assert.throws(() => feedbackArgs({ ...SCORE, record: { topicId: "11718992", sequenceNumber: 1 } }), /topic/);
  assert.throws(() => feedbackArgs({ ...SCORE, record: { topicId: "0.0.1", sequenceNumber: 0 } }), /sequence/);
});

test("feedbackURI follows the configured Mirror Node", () => {
  assert.equal(
    hcsMessageUri({ topicId: "0.0.7", sequenceNumber: 2 }, "https://mirror.example/"),
    "https://mirror.example/api/v1/topics/0.0.7/messages/2",
  );
});

test("registries: Hedera defaults to the official pair, Unichain to ours, env overrides need both addresses", () => {
  assert.deepEqual(registriesFromEnv("hedera-testnet", {}), OFFICIAL_REGISTRIES);
  assert.deepEqual(registriesFromEnv("unichain-sepolia", {}), UNICHAIN_SEPOLIA_REGISTRIES);
  const ours = {
    UNICHAIN_ERC8004_IDENTITY: "0x00000000000000000000000000000000000000a1",
    UNICHAIN_ERC8004_REPUTATION: "0x00000000000000000000000000000000000000b2",
  };
  assert.deepEqual(registriesFromEnv("unichain-sepolia", ours), {
    identity: "0x00000000000000000000000000000000000000A1",
    reputation: "0x00000000000000000000000000000000000000b2",
  });
  assert.throws(
    () => registriesFromEnv("unichain-sepolia", { UNICHAIN_ERC8004_IDENTITY: ours.UNICHAIN_ERC8004_IDENTITY }),
    /set both/,
  );
  assert.throws(() => registriesFromEnv("hedera-testnet", { HEDERA_ERC8004_REPUTATION: "0x12" }), /not an address/);
});

test("reputation is off without a scorer key, and a bad key never echoes itself", () => {
  assert.deepEqual(loadReputationSettings({}), { state: "off", reason: "SCORER_PRIVATE_KEY is not set" });
  const bad = loadReputationSettings({ SCORER_PRIVATE_KEY: "0xnotakey" });
  assert.equal(bad.state, "off");
  assert.ok(bad.state === "off" && !bad.reason.includes("notakey"));
  const zero = loadReputationSettings({ SCORER_PRIVATE_KEY: `0x${"0".repeat(64)}` });
  assert.ok(zero.state === "off" && /not a valid/.test(zero.reason));
  const on = loadReputationSettings({ SCORER_PRIVATE_KEY: `0x${"11".repeat(32)}` });
  assert.equal(on.state, "on");
  assert.ok(on.state === "on" && on.writer.chains().includes("hedera-testnet"));
});

test("scorecard links go to the chain's explorer", () => {
  assert.equal(
    registryUrl("hedera-testnet", OFFICIAL_REGISTRIES.reputation),
    `https://hashscan.io/testnet/contract/${OFFICIAL_REGISTRIES.reputation}`,
  );
  assert.equal(
    registryUrl("unichain-sepolia", OFFICIAL_REGISTRIES.reputation),
    `https://sepolia.uniscan.xyz/address/${OFFICIAL_REGISTRIES.reputation}`,
  );
});

test("a bad score rejects the promise instead of throwing at the call", async () => {
  const writer = new ReputationWriter({ scorer: privateKeyToAccount(`0x${"11".repeat(32)}`), chains: {} });
  let promise: Promise<unknown> | undefined;
  assert.doesNotThrow(() => {
    promise = writer.give({ ...SCORE, value: "87.5" });
  });
  await assert.rejects(promise as Promise<unknown>, /not an integer/);
});

test("the executor reads only the Identity registry: a missing or bad reputation variable leaves it on", () => {
  const env = {
    AGENT_WALLET_MNEMONIC: "test test test test test test test test test test test junk",
    HEDERA_VAULT_FACTORY: "0x00000000000000000000000000000000000000f1",
    HEDERA_ERC8004_IDENTITY: "0x00000000000000000000000000000000000000a1",
    HEDERA_ERC8004_REPUTATION: "not an address",
  };
  const settings = loadExecutorSettings(env);
  assert.equal(settings.state, "on");
  assert.ok(settings.state === "on");
  assert.equal(settings.chains["hedera-testnet"]?.identityRegistry, "0x00000000000000000000000000000000000000A1");
});

test("the Unichain default matches the deploy record", () => {
  const record = JSON.parse(
    readFileSync(new URL("../../../contracts/deployments/1301-erc8004.json", import.meta.url), "utf8"),
  ) as { chainId: number; identity: string; reputation: string; official: boolean; version: string };
  assert.deepEqual(
    { chainId: record.chainId, identity: record.identity, reputation: record.reputation, version: record.version },
    { chainId: 1301, ...UNICHAIN_SEPOLIA_REGISTRIES, version: "2.0.0" },
  );
  assert.equal(record.official, false);
});
