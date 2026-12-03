import { loadConfig } from "./config.ts";

/** URL the container health check calls: the wildcard listen addresses map to loopback, IPv6 gets brackets. */
export function healthUrl(env: NodeJS.ProcessEnv = process.env): string {
  const { host, port } = loadConfig(env);
  let target = host;
  if (host === "0.0.0.0") target = "127.0.0.1";
  else if (host === "::") target = "[::1]";
  else if (host.includes(":")) target = `[${host}]`;
  return `http://${target}:${port}/health`;
}

// Run by Docker's HEALTHCHECK: exit 0 when /health answers 2xx, 1 otherwise.
if (import.meta.main) {
  fetch(healthUrl(), { signal: AbortSignal.timeout(4000) }).then(
    (res) => process.exit(res.ok ? 0 : 1),
    () => process.exit(1),
  );
}
