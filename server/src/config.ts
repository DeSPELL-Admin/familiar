export interface ServerConfig {
  host: string;
  port: number;
}

/**
 * Reads runtime settings from the environment. Defaults match local development.
 * Empty values count as unset, because env files copied from .env.example carry `HOST=` and `PORT=`.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT?.trim() || "3402";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${env.PORT}"`);
  }
  return { host: env.HOST?.trim() || "127.0.0.1", port };
}
