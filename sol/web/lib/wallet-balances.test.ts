import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { exceedsBalance, startAmounts } from "./deposit.ts";
import { poolById } from "./pools.ts";
import { DEVNET_JUP_MINT, DEVNET_USDC_MINT } from "./token-check.ts";
import { associatedTokenAddress } from "./vault-tx.ts";
import { balanceNote, depositBalances, SOL_RESERVE, tokenBalance, walletBalances } from "./wallet-balances.ts";

const owner = Keypair.generate().publicKey;

/** A devnet RPC with `lamports` SOL and these raw token amounts by account address (6 decimals). */
function rpc(lamports: number, tokens: Record<string, bigint>, fail = false) {
  const asked: string[] = [];
  return {
    asked,
    async getBalance() {
      if (fail) throw new Error("fetch failed");
      return lamports;
    },
    async getAccountInfo(a: PublicKey) {
      if (fail) throw new Error("fetch failed");
      asked.push(a.toBase58());
      return a.toBase58() in tokens ? ({} as never) : null;
    },
    async getTokenAccountBalance(a: PublicKey) {
      const raw = tokens[a.toBase58()] ?? 0n;
      return { context: { slot: 1 }, value: { amount: raw.toString(), decimals: 6, uiAmount: null } } as never;
    },
  } as never as Parameters<typeof tokenBalance>[0] & { asked: string[] };
}

const ata = (mint: string) => associatedTokenAddress(new PublicKey(mint), owner).toBase58();

describe("the deposit card's wallet balances", () => {
  it("reads SOL less what creating the vault costs, and never below 0", async () => {
    assert.equal(await tokenBalance(rpc(2_000_000_000, {}), owner, "SOL"), 2 - SOL_RESERVE);
    assert.equal(await tokenBalance(rpc(10_000_000, {}), owner, "SOL"), 0);
  });

  it("reads a test token from the owner's associated account, and 0 when it doesn't exist", async () => {
    const c = rpc(0, { [ata(DEVNET_JUP_MINT)]: 1_234_500_000n });
    assert.equal(await tokenBalance(c, owner, "JUP"), 1234.5);
    assert.deepEqual(c.asked, [ata(DEVNET_JUP_MINT)]);
    assert.equal(await tokenBalance(rpc(0, {}), owner, "USDC"), 0);
  });

  it("reads both of a pool's tokens", async () => {
    const c = rpc(3_050_000_000, { [ata(DEVNET_USDC_MINT)]: 250_000_000n });
    assert.deepEqual(await walletBalances(c, owner, poolById("sol-usdc")), [3, 250]);
  });

  it("throws when the RPC can't be read, so the card keeps the sample", async () => {
    await assert.rejects(walletBalances(rpc(0, {}, true), owner, poolById("jup-usdc")));
  });

  it("uses the wallet's balances only for the account and pool they were read for", () => {
    const jup = poolById("jup-usdc");
    const o = owner.toBase58();
    const read = { key: `${o}:jup-usdc`, amounts: [10, 20] as [number, number] };
    assert.deepEqual(depositBalances(jup, o, read), { amounts: [10, 20], source: "wallet" });
    assert.deepEqual(depositBalances(jup, null, read), { amounts: jup.sampleBalances, source: "sample" });
    assert.equal(depositBalances(poolById("sol-usdc"), o, read).source, "sample");
    assert.equal(depositBalances(jup, Keypair.generate().publicKey.toBase58(), read).source, "sample");
    assert.equal(depositBalances(jup, o, null).source, "sample");
  });

  it("starts the deposit inside the balances, or unscaled when a needed token has none", () => {
    const start: [number, number] = [2400, 500];
    assert.deepEqual(startAmounts(start, [10_000, 10_000]), start);
    const fit = startAmounts(start, [1000, 10_000]);
    assert.ok(Math.abs(fit[0] - 900) < 1e-9 && Math.abs(fit[1] - 187.5) < 1e-9);
    assert.deepEqual(startAmounts(start, [120, 0]), start, "no USDC: the card says not enough, not $0");
    assert.ok(exceedsBalance(startAmounts(start, [120, 0]), [120, 0]));
  });

  it("says whose balances they are, and where more test tokens come from", () => {
    assert.match(balanceNote("sample", false, true), /^Sample balances/);
    assert.match(balanceNote("wallet", false, true), /0\.05 SOL kept/);
    assert.doesNotMatch(balanceNote("wallet", false, false), /SOL kept/);
    assert.match(balanceNote("wallet", true, false), /Ask the Familiar team/);
  });
});
