// Helpers for with-key.mjs: build the child command's environment so that it receives the deploy key
// as DEPLOYER_PRIVATE_KEY and nothing else that came from the key file (decision dec-2026-12-03-027).
import { parseEnv } from "node:util";

const ENV_FILE_FLAGS = [
  { flag: "--env-file", optional: false },
  { flag: "--env-file-if-exists", optional: true },
];

/**
 * Files given to Node with --env-file / --env-file-if-exists, in either `--flag=path` or `--flag path` form.
 * `optional` is true for --env-file-if-exists, where Node silently skips a missing file.
 */
export function envFiles(execArgv) {
  const files = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    for (const { flag, optional } of ENV_FILE_FLAGS) {
      if (arg.startsWith(`${flag}=`)) files.push({ path: arg.slice(flag.length + 1), optional });
      else if (arg === flag && i + 1 < execArgv.length) files.push({ path: execArgv[++i], optional });
    }
  }
  return files;
}

/** Variable names defined in dotenv text, parsed exactly as Node's --env-file does. Values are never returned. */
export function envNames(text) {
  return new Set(Object.keys(parseEnv(text)));
}

/**
 * Names to remove from the child: every variable of each env file that defines `keyVar` (the key file).
 * Other env files, e.g. the project's .env.local with RPC URLs, pass through.
 * Throws if any env file cannot be read again, because then its variables cannot be accounted for. This includes
 * a missing --env-file-if-exists file: it may have been loaded by Node and removed since, so fail closed.
 */
export function keyFileNames(files, keyVar, readFile) {
  const names = new Set([keyVar]);
  for (const { path } of files) {
    let text;
    try {
      text = readFile(path);
    } catch (error) {
      throw new Error(`cannot re-read env file ${path}: ${error?.code ?? error}`);
    }
    const fileNames = envNames(text);
    if (fileNames.has(keyVar)) for (const name of fileNames) names.add(name);
  }
  return names;
}

/**
 * The child's environment: the parent's, minus the key-file names and every CAPTURE_* variable,
 * plus DEPLOYER_PRIVATE_KEY.
 */
export function childEnv(parentEnv, dropNames, deployerKey) {
  const env = { ...parentEnv };
  for (const name of dropNames) delete env[name];
  for (const name of Object.keys(env)) {
    if (name.startsWith("CAPTURE_")) delete env[name];
  }
  env.DEPLOYER_PRIVATE_KEY = deployerKey;
  return env;
}
