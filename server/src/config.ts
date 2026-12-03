export interface ServerConfig {
  host: string;
  port: number;
}

/** Reads runtime settings from the environment. Defaults match local development. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.PORT ?? 3402);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer between 0 and 65535, got "${env.PORT}"`);
  }
  return { host: env.HOST ?? "127.0.0.1", port };
}
