/**
 * Creates the agent wallets' master mnemonic in a new env file, without showing it:
 *
 *   node server/src/executor/new-seed.ts <file>
 *
 * Writes one line `AGENT_WALLET_MNEMONIC=<24 words>` (unquoted, so both `node --env-file` and `docker --env-file` read
 * it the same) to a file that must not exist yet, readable by its owner only (mode 600). Prints the path and the word
 * count, never a word. Every owner's agent wallet derives from it: losing it loses the wallets' gas and identities, and
 * anyone holding it controls every agent wallet. Keep an offline copy; replacing it means every vault's setAgent again.
 */
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { english, generateMnemonic } from "viem/accounts";
import { isValidMnemonic } from "./wallets.ts";

/** Writes a fresh 24-word mnemonic to `path` (which must not exist), mode 600. Returns the word count. */
export function writeSeedFile(path: string): number {
  const mnemonic = generateMnemonic(english, 256);
  if (!isValidMnemonic(mnemonic)) throw new Error("generated an invalid mnemonic");
  // O_EXCL: never overwrite an existing seed (that would orphan every agent wallet derived from it).
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, `AGENT_WALLET_MNEMONIC=${mnemonic}\n`);
  } finally {
    closeSync(fd);
  }
  return mnemonic.split(" ").length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node server/src/executor/new-seed.ts <file>");
    process.exit(2);
  }
  const path = resolve(target);
  try {
    const words = writeSeedFile(path);
    console.log(`wrote AGENT_WALLET_MNEMONIC (${words} words) to ${path}, mode 600. Nothing was printed.`);
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.error(code === "EEXIST" ? `${path} already exists; not overwriting it` : String(error));
    process.exit(1);
  }
}
