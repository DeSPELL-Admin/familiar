// `pnpm idl`: builds the program with Anchor and copies the IDL and its type into client/idl.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { has, run, solanaEnv } from "./solana-env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = solanaEnv();
if (!has("anchor", env)) {
  console.error("anchor is not installed (Anchor 1.2.2 and the Solana CLI are needed to build the program)");
  process.exit(1);
}
run("anchor", ["build"], { cwd: root, env });
run(process.execPath, [join(root, "scripts", "sync-idl.mjs")], { cwd: root, env });
run("pnpm", ["exec", "biome", "format", "--write", "client/idl"], { cwd: root, env });
