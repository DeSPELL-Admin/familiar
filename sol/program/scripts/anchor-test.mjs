// `pnpm test`: the program's Rust unit tests, then `anchor test` on a local solana-test-validator (ports in
// Anchor.toml) with Orca Whirlpool, SPL Stake Pool and Memo cloned from devnet. Nothing is sent to devnet.
//
// The provider wallet is a throwaway key made here for the local validator (.anchor/, git-ignored).
// Without the Solana toolchain (as in the repository's general CI job) it says so and stops without failing;
// set FAMILIAR_REQUIRE_ANCHOR=1 to make that an error.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { has, run, solanaEnv } from "./solana-env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = solanaEnv();

const missing = ["cargo", "anchor", "solana-test-validator", "solana-keygen"].filter((c) => !has(c, env));
if (missing.length > 0) {
  const message = `sol-program: anchor test not run, missing ${missing.join(", ")} (Anchor 1.2.2 + Solana CLI)`;
  if (process.env.FAMILIAR_REQUIRE_ANCHOR === "1") {
    console.error(message);
    process.exit(1);
  }
  console.warn(message);
  process.exit(0);
}

run("cargo", ["test", "-p", "familiar_vault", "--quiet"], { cwd: root, env });

const wallet = join(root, ".anchor", "test-wallet.json");
if (!existsSync(wallet)) {
  mkdirSync(dirname(wallet), { recursive: true });
  run("solana-keygen", ["new", "--no-bip39-passphrase", "--silent", "--outfile", wallet], { cwd: root, env });
}

run("anchor", ["test", "--validator", "legacy", "--provider.wallet", wallet, ...process.argv.slice(2)], {
  cwd: root,
  env,
});
