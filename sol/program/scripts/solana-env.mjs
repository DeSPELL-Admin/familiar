// Finds the Solana and Anchor command-line tools in their usual install folders, so `pnpm` scripts work in a shell
// whose PATH does not list them.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export function solanaEnv() {
  const home = homedir();
  const extra = [
    join(home, ".cargo", "bin"),
    join(home, ".local", "share", "solana", "install", "active_release", "bin"),
    join(home, ".avm", "bin"),
  ];
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ""].join(delimiter), NO_DNA: "1" };
}

export function has(command, env) {
  return spawnSync(command, ["--version"], { env, stdio: "ignore" }).status === 0;
}

export function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
