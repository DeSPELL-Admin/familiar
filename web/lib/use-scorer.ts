"use client";

import type { ChainKey } from "@familiar/shared";
import { useEffect, useState } from "react";
import { readScorerVault, type ScorerVault } from "./scorecard.ts";

export type ScorerState =
  | { state: "loading" }
  /** The scorer is off on the server (no key, chain not served) or the server is not running. */
  | { state: "off"; reason: string }
  | { state: "ready"; view: ScorerVault };

const POLL_MS = 30_000;

/** Reads the scorer's view of the vault through the server, and re-reads it every 30 seconds. */
export function useScorer(chain: ChainKey, vault: string): ScorerState {
  const [state, setState] = useState<ScorerState>({ state: "loading" });
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setState({ state: "loading" });
    const read = async () => {
      let next: ScorerState;
      try {
        const res = await fetch(`/api/scorer/vault?${new URLSearchParams({ chain, vault })}`, { cache: "no-store" });
        const body: unknown = await res.json().catch(() => null);
        const view = res.ok ? readScorerVault(body) : null;
        const b = (body ?? {}) as { reason?: unknown; error?: unknown };
        next = view
          ? { state: "ready", view }
          : {
              state: "off",
              reason:
                typeof b.reason === "string"
                  ? b.reason
                  : typeof b.error === "string"
                    ? b.error
                    : `server answered ${res.status}`,
            };
      } catch {
        next = { state: "off", reason: "the scorer could not be read" };
      }
      if (stop) return;
      // A failed re-read keeps the scores already shown.
      setState((prev) => (next.state === "off" && prev.state === "ready" ? prev : next));
      timer = setTimeout(read, POLL_MS);
    };
    void read();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [chain, vault]);
  return state;
}
