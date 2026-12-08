/**
 * One live token safety run (DES-969): the devnet SOL/USDC vault's tokens (and the mainnet tokens they stand for),
 * JUP/USDC on mainnet, then two tokens that must block: USDT (not on our list, Tether can mint and freeze it) and a
 * mainnet token calling itself USDC. Reads mint accounts with getAccountInfo and CoinGecko's token info; sends nothing.
 *
 *   pnpm -C sol/data safety
 */
import { CoinGeckoClient } from "../src/client.ts";
import { DEVNET_TEST_JITOSOL_MINT, DEVNET_TEST_USDC_MINT, JUP_MINT, USDC_MINT, WSOL_MINT } from "../src/pools.ts";
import { COINGECKO_ATTRIBUTION } from "../src/sourced.ts";
import { checkVaultTokens, type TokenSafety } from "../src/token-safety.ts";
import { SAFETY_EXAMPLES } from "./safety-examples.ts";

const client = new CoinGeckoClient();
const started = Date.now();

function show(title: string, ok: boolean, tokens: TokenSafety[], fetchedAt: string) {
  console.log(`\n${title}: ${ok ? "PASSED" : "BLOCKED"} (CoinGecko fetched ${fetchedAt})`);
  for (const t of tokens) {
    const gt = t.coingecko.gtScore === null ? "—" : `${Math.round(t.coingecko.gtScore)} / 100`;
    console.log(
      `  ${t.ok ? "ok     " : "BLOCKED"} ${(t.symbol === null ? t.mint : `${t.symbol}${t.tag === null ? "" : ` (${t.tag})`}`).padEnd(44)} ${t.cluster.padEnd(7)} slot ${t.slot}` +
        `  mint ${t.mintAuthority?.status ?? "—"} · freeze ${t.freezeAuthority?.status ?? "—"} · GT ${gt}`,
    );
    for (const b of t.blocks) console.log(`      ✗ ${b}`);
    for (const n of t.notes) console.log(`      · ${n}`);
  }
}

// The devnet table supplies what each test token stands for on mainnet.
const vault = await checkVaultTokens(client, [
  { mint: WSOL_MINT },
  { mint: DEVNET_TEST_USDC_MINT },
  { mint: DEVNET_TEST_JITOSOL_MINT },
]);
show("Devnet SOL/USDC vault with idle SOL staked", vault.data.ok, vault.data.tokens, vault.fetchedAt);

const jup = await checkVaultTokens(client, [{ mint: JUP_MINT }, { mint: USDC_MINT }], { cluster: "mainnet" });
show("JUP/USDC (mainnet tokens)", jup.data.ok, jup.data.tokens, jup.fetchedAt);

const bad = await checkVaultTokens(client, [{ mint: SAFETY_EXAMPLES.usdt }, { mint: SAFETY_EXAMPLES.usdcLookalike }], {
  cluster: "mainnet",
});
show("USDT and a USDC look-alike", bad.data.ok, bad.data.tokens, bad.fetchedAt);
console.log("\nVault blocks (as the council shows them):");
for (const b of bad.data.blocks) console.log(`  - ${b}`);

console.log(
  `\nrun ${new Date(started).toISOString()}, requests ${client.stats.requests}, ${((Date.now() - started) / 1000).toFixed(0)} s. ${COINGECKO_ATTRIBUTION}.`,
);
