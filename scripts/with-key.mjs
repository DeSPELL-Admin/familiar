#!/usr/bin/env node
// Runs one command with the team's injected testnet key. The key is never written to a file,
// never passed as an argument, and is masked in the command's output.
//
//   node --env-file=.env.local --env-file=<team key file> scripts/with-key.mjs -- forge script ... --broadcast
//
// The key is read from CAPTURE_PRIVATE_KEY (change with --from <VAR>), removed from this process,
// and handed to the child only as DEPLOYER_PRIVATE_KEY. Solidity scripts read vm.envUint("DEPLOYER_PRIVATE_KEY").
// Other variables from the key file (and any CAPTURE_* variable) are removed from the child's environment;
// variables from other env files given before it (e.g. --env-file=../.env.local for RPC URLs) are kept.
// Every line the child prints has the key (hex and decimal) replaced with [redacted].
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { childEnv, envFilePaths, envNames } from "./lib/key-env.mjs";

const args = process.argv.slice(2);
let from = "CAPTURE_PRIVATE_KEY";
if (args[0] === "--from") {
  if (!args[1] || args[1].startsWith("-")) {
    console.error("with-key: --from needs a variable name, e.g. --from CAPTURE_PRIVATE_KEY");
    process.exit(2);
  }
  from = args[1];
  args.splice(0, 2);
}
if (args[0] === "--") args.shift();

const raw = from ? process.env[from] : undefined;
if (from) delete process.env[from];
if (!raw) {
  console.error(`with-key: ${from} is not set. Pass the key file with --env-file`);
  process.exit(2);
}
if (args.length === 0) {
  console.error("with-key: no command to run");
  process.exit(2);
}
const hex = raw.trim().replace(/^0x/i, "").toLowerCase();
if (!/^[0-9a-f]{64}$/.test(hex)) {
  console.error(`with-key: ${from} is not a 32-byte hex key`);
  process.exit(2);
}

const hexPattern = new RegExp(hex, "gi");
const decimal = BigInt(`0x${hex}`).toString(10);
const scrub = (line) => line.replace(hexPattern, "[redacted]").split(decimal).join("[redacted]");

// Names only: env files are read here just to learn which variables they define. Only a file that defines
// the key variable counts as a key file; other env files (e.g. ../.env.local with RPC URLs) pass through.
const keyFileNames = new Set([from]);
for (const path of envFilePaths(process.execArgv)) {
  let names;
  try {
    names = envNames(readFileSync(path, "utf8"));
  } catch {
    continue; // --env-file-if-exists with a missing file
  }
  if (names.has(from)) for (const name of names) keyFileNames.add(name);
}

const child = spawn(args[0], args.slice(1), {
  env: childEnv(process.env, keyFileNames, `0x${hex}`),
  stdio: ["inherit", "pipe", "pipe"],
});
const relay = (stream, sink) =>
  new Promise((resolve) => {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    lines.on("line", (line) => sink.write(`${scrub(line)}\n`));
    lines.on("close", resolve);
  });
const relayed = Promise.all([relay(child.stdout, process.stdout), relay(child.stderr, process.stderr)]);
const exited = new Promise((resolve) => {
  child.on("error", (err) => {
    console.error(`with-key: ${err.message}`);
    resolve(1);
  });
  child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 1)));
});
const [code] = await Promise.all([exited, relayed]);
// exitCode instead of process.exit(): lets buffered stdout/stderr (e.g. deployed addresses) flush to a pipe.
process.exitCode = code;
