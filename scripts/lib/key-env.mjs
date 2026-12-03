// Helpers for with-key.mjs: build the child command's environment so that it receives the deploy key
// as DEPLOYER_PRIVATE_KEY and nothing else that came from the key file (decision dec-2026-12-03-027).

const ENV_FILE_FLAGS = ["--env-file", "--env-file-if-exists"];

/** Paths given to Node with --env-file / --env-file-if-exists, in either `--flag=path` or `--flag path` form. */
export function envFilePaths(execArgv) {
  const paths = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    for (const flag of ENV_FILE_FLAGS) {
      if (arg.startsWith(`${flag}=`)) paths.push(arg.slice(flag.length + 1));
      else if (arg === flag && i + 1 < execArgv.length) paths.push(execArgv[++i]);
    }
  }
  return paths;
}

/** Variable names defined in dotenv text. Values are never returned. */
export function envNames(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

/**
 * The child's environment: the parent's, minus every name from the key file(s) and every CAPTURE_* variable,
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
