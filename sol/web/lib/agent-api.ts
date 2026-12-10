"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { keepShown, pollAgent } from "./agent-refresh.ts";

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

/**
 * `path` null waits. `reload` reads again (after a write). With `every` (ms), it keeps reading: again `every` ms after
 * each answer, paused while the tab is hidden and read at once when it shows again. Any read of the same path that
 * can't reach the agent, on the timer or after `reload`, keeps what is shown (lib/agent-refresh.ts).
 */
export function useAgent<T>(path: string | null, every: number | null = null): AgentAnswer<T> & { reload(): void } {
  // The answer is kept with its path, so a new path starts from "loading", not from the last path's answer.
  const [shown, setShown] = useState<{ path: string | null; answer: AgentAnswer<T> }>({
    path,
    answer: { state: "loading" },
  });
  const [n, setN] = useState(0);
  // The pace is read on each turn, so 5 s → 30 s goes on without reading everything again at once.
  const pace = useRef(every);
  pace.current = every;
  const polls = every !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `n` is the reload counter
  useEffect(() => {
    if (path === null) return;
    return pollAgent({
      read: () => getAgent<T>(path),
      onAnswer: (a) => setShown((s) => ({ path, answer: s.path === path ? keepShown(s.answer, a) : a })),
      every: () => pace.current,
      page: polls && typeof document !== "undefined" ? document : null,
    });
  }, [path, n, polls]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  const answer: AgentAnswer<T> = shown.path === path ? shown.answer : { state: "loading" };
  return { ...answer, reload };
}
