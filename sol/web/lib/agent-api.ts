"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Reads from the agent API through this site's proxy (`/api/agent/...`, lib/agent-proxy.ts). A screen uses the API's
 * answer when there is one, and its demo data (with the Demo tag) only while the API can't be reached.
 */

export type AgentAnswer<T> =
  | { state: "loading" }
  | { state: "ok"; data: T }
  /** The API answered that it has no such thing (404). */
  | { state: "missing" }
  /** The API is not there (no agent, proxy 502, network). */
  | { state: "offline" };

export async function getAgent<T>(path: string, fetchImpl: typeof fetch = fetch): Promise<AgentAnswer<T>> {
  try {
    const res = await fetchImpl(`/api/agent${path}`, { cache: "no-store", headers: { accept: "application/json" } });
    if (res.status === 404) return { state: "missing" };
    if (!res.ok) return { state: "offline" };
    return { state: "ok", data: (await res.json()) as T };
  } catch {
    return { state: "offline" };
  }
}

/** `path` null waits. `reload` reads again (after a write). */
export function useAgent<T>(path: string | null): AgentAnswer<T> & { reload(): void } {
  const [answer, setAnswer] = useState<AgentAnswer<T>>({ state: "loading" });
  const [n, setN] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `n` is the reload counter
  useEffect(() => {
    if (path === null) return;
    let live = true;
    getAgent<T>(path).then((a) => {
      if (live) setAnswer(a);
    });
    return () => {
      live = false;
    };
  }, [path, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...answer, reload };
}
