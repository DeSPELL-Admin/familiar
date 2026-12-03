import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv, envFilePaths, envNames } from "./key-env.mjs";

const withKey = fileURLToPath(new URL("../with-key.mjs", import.meta.url));

test("envFilePaths reads both flag forms", () => {
  assert.deepEqual(envFilePaths(["--env-file=/a", "--env-file-if-exists", "/b", "--watch"]), ["/a", "/b"]);
});

test("envNames returns names only", () => {
  const names = envNames("# comment\nCAPTURE_PRIVATE_KEY=x\nexport OTHER_TOKEN = y\n\nnot a line\n");
  assert.deepEqual([...names], ["CAPTURE_PRIVATE_KEY", "OTHER_TOKEN"]);
});

test("childEnv drops key-file and CAPTURE_* names and adds DEPLOYER_PRIVATE_KEY", () => {
  const env = childEnv({ PATH: "/bin", OTHER_TOKEN: "t", CAPTURE_EXTRA: "c" }, new Set(["OTHER_TOKEN"]), "0xkey");
  assert.deepEqual(env, { PATH: "/bin", DEPLOYER_PRIVATE_KEY: "0xkey" });
});

test("with-key.mjs passes only DEPLOYER_PRIVATE_KEY from the key file, and keeps other env files", () => {
  const dir = mkdtempSync(join(tmpdir(), "with-key-"));
  try {
    const projectFile = join(dir, "project.env");
    const keyFile = join(dir, "key.env");
    writeFileSync(projectFile, "UNICHAIN_SEPOLIA_RPC_URL=http://rpc.example\n");
    // Throwaway value built at run time; not a real key.
    writeFileSync(keyFile, `CAPTURE_PRIVATE_KEY=${"ab".repeat(32)}\nOTHER_SECRET=do-not-pass\n`);
    const probe =
      "console.log(JSON.stringify({ deployer: process.env.DEPLOYER_PRIVATE_KEY, other: process.env.OTHER_SECRET ?? null, capture: process.env.CAPTURE_PRIVATE_KEY ?? null, rpc: process.env.UNICHAIN_SEPOLIA_RPC_URL ?? null }))";
    const result = spawnSync(
      process.execPath,
      [`--env-file=${projectFile}`, `--env-file=${keyFile}`, withKey, "--", process.execPath, "-e", probe],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      deployer: "0x[redacted]",
      other: null,
      capture: null,
      rpc: "http://rpc.example",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
