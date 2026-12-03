"use client";

import type { ChainKey } from "@familiar/shared";
import { useEffect, useState } from "react";
import type { VaultLog } from "./council-log.ts";

export type VaultLogState =
  | { state: "loading" }
  /** The server has no HCS topic set, or is not running. */
  | { state: "off"; reason: string }
  | { state: "ready"; log: VaultLog; topicId: string | null; topicUrl: string | null };

const POLL_MS = 15_000;

/** A failed re-read keeps what was already shown; only a first read that fails turns the log off. */
function keepReady(prev: VaultLogState, reason: string): VaultLogState {
  return prev.state === "ready" ? prev : { state: "off", reason };
}

/** Reads the vault's decision log from the HCS topic through the server, and re-reads it every 15 seconds. */
export function useVaultLog(chain: ChainKey, vault: string): VaultLogState {
  const [state, setState] = useState<VaultLogState>({ state: "loading" });
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setState({ state: "loading" });
    const read = async () => {
      try {
        const [vaultRes, topicRes] = await Promise.all([
          fetch(`/api/hcs/vault?${new URLSearchParams({ chain, vault })}`, { cache: "no-store" }),
          fetch("/api/hcs", { cache: "no-store" }),
        ]);
        const body = (await vaultRes.json()) as Partial<VaultLog> & { reason?: string; error?: string };
        const topic = (await topicRes.json()) as { topicId?: string; hashscan?: string };
        if (stop) return;
        if (!vaultRes.ok || !Array.isArray(body.decisions) || !Array.isArray(body.tierChanges)) {
          const reason = body.reason ?? body.error ?? `server answered ${vaultRes.status}`;
          setState((prev) => keepReady(prev, reason));
        } else {
          setState({
            state: "ready",
            log: { decisions: body.decisions, tierChanges: body.tierChanges },
            topicId: topic.topicId ?? null,
            topicUrl: topic.hashscan ?? null,
          });
        }
      } catch {
        if (!stop) setState((prev) => keepReady(prev, "the decision log could not be read"));
      }
      if (!stop) timer = setTimeout(read, POLL_MS);
    };
    void read();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [chain, vault]);
  return state;
}
