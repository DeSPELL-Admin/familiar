import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import type { Hex } from "@familiar/shared";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";
import { AgentWallets, agentWalletsFromEnv, isValidMnemonic } from "./wallets.ts";

// A fresh mnemonic per run: no seed phrase is ever written into the repository.
const MNEMONIC = generateMnemonic(english);
const ALICE: Hex = "0x1111111111111111111111111111111111111111";
const BOB: Hex = "0x2222222222222222222222222222222222222222";

test("each owner gets the wallet at m/44'/60'/0'/0/<owner number>, the same one every time", () => {
  const wallets = new AgentWallets(MNEMONIC);
  const alice = wallets.of(ALICE);
  assert.equal(alice.index, wallets.numberOf(ALICE));
  assert.equal(alice.address, mnemonicToAccount(MNEMONIC, { addressIndex: alice.index }).address);
  assert.equal(wallets.signer(ALICE).address, alice.address);
  // Same owner, any address casing, another instance: same wallet.
  assert.equal(new AgentWallets(MNEMONIC).of(ALICE.toUpperCase().replace("0X", "0x") as Hex).address, alice.address);
  // Different owners, different wallets.
  assert.notEqual(wallets.of(BOB).address, alice.address);
});

test("owner numbers are non-hardened (31 bits), spread, and keyed by the seed", () => {
  const wallets = new AgentWallets(MNEMONIC);
  const other = new AgentWallets(generateMnemonic(english));
  const numbers = new Set<number>();
  let same = 0;
  for (let i = 1; i <= 200; i++) {
    const owner = `0x${i.toString(16).padStart(40, "0")}` as Hex;
    const n = wallets.numberOf(owner);
    assert.ok(Number.isInteger(n) && n >= 0 && n < 2 ** 31);
    assert.equal(wallets.numberOf(owner.toUpperCase().replace("0X", "0x") as Hex), n, "any casing");
    numbers.add(n);
    if (other.numberOf(owner) === n) same++;
  }
  assert.equal(numbers.size, 200);
  // Another seed numbers the same owners differently: the number cannot be computed (or ground) without the seed.
  assert.equal(same, 0);
  assert.throws(() => wallets.numberOf("0x1234" as Hex), /not an address/);
});

test("a mnemonic with a bad word or checksum is refused without echoing it", () => {
  assert.ok(isValidMnemonic(MNEMONIC));
  const words = MNEMONIC.split(" ");
  // Swapping two different words almost always breaks the 4-bit checksum; find a swap that does.
  let broken = "";
  for (let i = 1; i < words.length && !broken; i++) {
    const swapped = [...words];
    [swapped[0], swapped[i]] = [swapped[i] as string, swapped[0] as string];
    if (swapped[0] !== words[0] && !isValidMnemonic(swapped.join(" "))) broken = swapped.join(" ");
  }
  assert.ok(broken, "found a swap that breaks the checksum");
  for (const bad of [broken, `${MNEMONIC} extra`, MNEMONIC.replace(words[0] as string, "notaword"), ""]) {
    assert.equal(isValidMnemonic(bad), false);
    assert.throws(
      () => new AgentWallets(bad),
      (error: Error) => !error.message.includes(words[1] as string),
    );
  }
});

test("the wallets object never prints its seed or keys", () => {
  const wallets = new AgentWallets(MNEMONIC);
  wallets.of(ALICE);
  const shown = [inspect(wallets, { depth: 10, showHidden: true }), JSON.stringify({ wallets }), String(wallets)];
  for (const text of shown) {
    for (const word of new Set(MNEMONIC.split(" "))) assert.ok(!text.includes(` ${word} `), "no mnemonic word");
    assert.ok(!/[0-9a-f]{64}/i.test(text), "no 32-byte hex");
  }
});

test("off without AGENT_WALLET_MNEMONIC; on with it", () => {
  assert.equal(agentWalletsFromEnv({}), null);
  assert.equal(agentWalletsFromEnv({ AGENT_WALLET_MNEMONIC: "  " }), null);
  const wallets = agentWalletsFromEnv({ AGENT_WALLET_MNEMONIC: ` ${MNEMONIC} ` });
  assert.equal(wallets?.of(ALICE).address, new AgentWallets(MNEMONIC).of(ALICE).address);
});
