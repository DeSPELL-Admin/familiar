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

test("each owner gets the wallet at m/44'/60'/<slot account>'/0/<slot index>, the same one every time", () => {
  const wallets = new AgentWallets(MNEMONIC);
  const alice = wallets.of(ALICE);
  const slot = wallets.slotOf(ALICE);
  assert.deepEqual({ account: alice.account, index: alice.index }, slot);
  // The standard BIP-44 derivation (viem's) at that path gives the same address.
  const standard = mnemonicToAccount(MNEMONIC, { accountIndex: slot.account, addressIndex: slot.index });
  assert.equal(alice.address, standard.address);
  assert.equal(wallets.signer(ALICE).address, alice.address);
  // Same owner, any address casing, another instance: same wallet.
  assert.equal(new AgentWallets(MNEMONIC).of(ALICE.toUpperCase().replace("0X", "0x") as Hex).address, alice.address);
  // Different owners, different wallets.
  assert.notEqual(wallets.of(BOB).address, alice.address);
});

test("slots are two 31-bit numbers, spread over both, and keyed by the seed", () => {
  const wallets = new AgentWallets(MNEMONIC);
  const other = new AgentWallets(generateMnemonic(english));
  const accounts = new Set<number>();
  const indexes = new Set<number>();
  let same = 0;
  for (let i = 1; i <= 200; i++) {
    const owner = `0x${i.toString(16).padStart(40, "0")}` as Hex;
    const slot = wallets.slotOf(owner);
    for (const n of [slot.account, slot.index]) assert.ok(Number.isInteger(n) && n >= 0 && n < 2 ** 31);
    assert.deepEqual(wallets.slotOf(owner.toUpperCase().replace("0X", "0x") as Hex), slot, "any casing");
    accounts.add(slot.account);
    indexes.add(slot.index);
    const theirs = other.slotOf(owner);
    if (theirs.account === slot.account || theirs.index === slot.index) same++;
  }
  // Both halves vary from owner to owner (62 bits in all, not one number with a fixed account).
  assert.equal(accounts.size, 200);
  assert.equal(indexes.size, 200);
  // Another seed puts the same owners elsewhere: a slot cannot be computed (or ground) without the seed.
  assert.equal(same, 0);
  assert.throws(() => wallets.slotOf("0x1234" as Hex), /not an address/);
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
