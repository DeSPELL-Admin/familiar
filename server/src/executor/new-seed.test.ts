import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentWalletsFromEnv, isValidMnemonic } from "./wallets.ts";

// Throwaway seeds in a temporary folder, deleted afterwards.
const dir = mkdtempSync(join(tmpdir(), "familiar-seed-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const script = fileURLToPath(new URL("./new-seed.ts", import.meta.url));

test("writes a valid 24-word mnemonic, owner-only, printing none of it, and never overwrites", async () => {
  const path = join(dir, "agent-wallet.env");
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, path]);
  assert.match(stdout, /wrote AGENT_WALLET_MNEMONIC \(24 words\)/);
  assert.equal(stderr, "");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const text = readFileSync(path, "utf8");
  const [, phrase = ""] = text.trim().split("=", 2);
  assert.ok(isValidMnemonic(phrase));
  for (const word of phrase.split(" ")) assert.ok(!stdout.includes(` ${word} `));
  // The file loads as the server reads it.
  assert.ok(agentWalletsFromEnv({ AGENT_WALLET_MNEMONIC: phrase }));

  const again = await promisify(execFile)(process.execPath, [script, path]).then(
    () => null,
    (error: { code: number; stderr: string }) => error,
  );
  assert.equal(again?.code, 1);
  assert.match(again?.stderr ?? "", /already exists; not overwriting it/);
  assert.equal(readFileSync(path, "utf8"), text, "the first seed is untouched");
});
