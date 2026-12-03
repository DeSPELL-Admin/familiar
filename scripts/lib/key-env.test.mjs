import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { childEnv, envFiles, envNames, keyFileNames } from "./key-env.mjs";

const withKey = fileURLToPath(new URL("../with-key.mjs", import.meta.url));

// Throwaway value built at run time; not a real key.
const DUMMY_KEY = "ab".repeat(32);

test("envFiles reads both flag forms and marks --env-file-if-exists optional", () => {
  assert.deepEqual(envFiles(["--env-file=/a", "--env-file-if-exists", "/b", "--watch"]), [
    { path: "/a", optional: false },
    { path: "/b", optional: true },
  ]);
});

test("envNames matches Node's parser, including multi-line values", () => {
  const text = [
    "# comment",
    "CAPTURE_PRIVATE_KEY=x",
    "export OTHER_TOKEN = y",
    'MULTI="first line',
    "NOT_A_NAME=inside the quoted value",
    'last line"',
    "dotted.name=z",
    "not a line",
  ].join("\n");
  const names = envNames(text);
  assert.deepEqual(names, new Set(Object.keys(parseEnv(text))));
  assert.ok(!names.has("NOT_A_NAME"));
  assert.ok(names.has("MULTI"));
});

test("keyFileNames drops only the file that defines the key variable", () => {
  const files = { "/project": "RPC_URL=r\n", "/key": "CAPTURE_PRIVATE_KEY=k\nOTHER_SECRET=s\n" };
  const names = keyFileNames(
    [
      { path: "/project", optional: false },
      { path: "/key", optional: false },
    ],
    "CAPTURE_PRIVATE_KEY",
    (path) => files[path],
  );
  assert.deepEqual(names, new Set(["CAPTURE_PRIVATE_KEY", "OTHER_SECRET"]));
});

test("keyFileNames fails when a loaded file cannot be read again", () => {
  const unreadable = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.throws(
    () => keyFileNames([{ path: "/key", optional: false }], "CAPTURE_PRIVATE_KEY", unreadable("EACCES")),
    /cannot re-read env file \/key: EACCES/,
  );
  // A missing --env-file-if-exists file may have been loaded and then removed, so it fails closed too.
  assert.throws(
    () => keyFileNames([{ path: "/gone", optional: true }], "CAPTURE_PRIVATE_KEY", unreadable("ENOENT")),
    /cannot re-read env file \/gone: ENOENT/,
  );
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
    writeFileSync(projectFile, "FIXTURE_RPC_URL=http://rpc.example\n");
    writeFileSync(keyFile, `CAPTURE_PRIVATE_KEY=${DUMMY_KEY}\nOTHER_SECRET=do-not-pass\n`);
    const probe =
      "console.log(JSON.stringify({ deployer: process.env.DEPLOYER_PRIVATE_KEY, other: process.env.OTHER_SECRET ?? null, capture: process.env.CAPTURE_PRIVATE_KEY ?? null, rpc: process.env.FIXTURE_RPC_URL ?? null }))";
    // Isolated environment: nothing from the developer's or CI's shell (real RPC URLs, keys) reaches the run.
    const result = spawnSync(
      process.execPath,
      [`--env-file=${projectFile}`, `--env-file=${keyFile}`, withKey, "--", process.execPath, "-e", probe],
      { encoding: "utf8", env: {} },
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
