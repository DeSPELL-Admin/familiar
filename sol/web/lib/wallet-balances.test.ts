import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { exceedsBalance, startAmounts } from "./deposit.ts";
import { poolById } from "./pools.ts";
import { DEVNET_JUP_MINT, DEVNET_USDC_MINT } from "./token-check.ts";
import { associatedTokenAddress } from "./vault-tx.ts";
import {
  balanceNote,
  DEPOSIT_SOL_RESERVE,
  depositBalances,
  SOL_RESERVE,
  shortTokens,
  tokenBalance,
  walletBalances,
} from "./wallet-balances.ts";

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
    // Only the deposit left (the vault exists): its smaller reserve.
    const [sol] = await walletBalances(c, owner, poolById("sol-usdc"), DEPOSIT_SOL_RESERVE);
    assert.ok(Math.abs(sol - (3 + SOL_RESERVE - DEPOSIT_SOL_RESERVE)) < 1e-9);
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
    assert.deepEqual(depositBalances(jup, o, { key: `${o}:jup-usdc`, failed: true }), {
      amounts: jup.sampleBalances,
      source: "failed",
    });
  });

  it("starts the deposit inside the balances, or unscaled when a needed token has none", () => {
    const start: [number, number] = [2400, 500];
    assert.deepEqual(startAmounts(start, [10_000, 10_000]), start);
    const fit = startAmounts(start, [1000, 10_000]);
    assert.ok(Math.abs(fit[0] - 900) < 1e-9 && Math.abs(fit[1] - 187.5) < 1e-9);
    assert.deepEqual(startAmounts(start, [120, 0]), start, "no USDC: the card says not enough, not $0");
    assert.ok(exceedsBalance(startAmounts(start, [120, 0]), [120, 0]));
  });

  it("says whose balances they are, and where more SOL or test tokens come from", () => {
    assert.match(balanceNote("sample", [], true), /^Sample balances/);
    assert.match(balanceNote("failed", [], true), /^Couldn’t read your devnet balances/);
    assert.match(balanceNote("wallet", [], true), /0\.05 SOL kept/);
    assert.doesNotMatch(balanceNote("wallet", [], false), /SOL kept/);
    assert.equal(balanceNote("wallet", ["USDC"], true), "Get test tokens from the Familiar team");
    assert.equal(balanceNote("wallet", ["SOL"], true), "Get devnet SOL from faucet.solana.com");
    assert.equal(
      balanceNote("wallet", ["SOL", "USDC"], true),
      "Get devnet SOL from faucet.solana.com and test tokens from the Familiar team",
    );
  });

  it("names the tokens the deposit needs more of", () => {
    const sol = poolById("sol-usdc");
    assert.deepEqual(shortTokens([2, 300], [1, 500], sol), ["SOL"]);
    assert.deepEqual(shortTokens([2, 300], [3, 0], sol), ["USDC"]);
    assert.deepEqual(shortTokens([2, 300], [3, 500], sol), []);
  });
});
