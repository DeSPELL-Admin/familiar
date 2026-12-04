"use client";

import type { ChainKey } from "@familiar/shared";
import { useEffect, useState } from "react";
import { readVaultLog, type VaultLog } from "./council-log.ts";

export type VaultLogState =
  | { state: "loading" }
  /** The server has no HCS topic set, or is not running. */
  | { state: "off"; reason: string }
  | {
      state: "ready";
      log: VaultLog;
      /** Entries on the topic the screens could not read (older or newer format), left out. */
      skipped: number;
      topicId: string | null;
      topicUrl: string | null;
    };

const POLL_MS = 15_000;

/** A failed re-read keeps what was already shown; only a first read that fails turns the log off. */
function keepReady(prev: VaultLogState, reason: string): VaultLogState {
  return prev.state === "ready" ? prev : { state: "off", reason };
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** The topic id and HashScan link. Only the header link needs it, so a failure leaves them out and nothing else. */
async function readTopic(): Promise<{ topicId: string | null; topicUrl: string | null }> {
  try {
    const body = (await readJson(await fetch("/api/hcs", { cache: "no-store" }))) as {
      topicId?: unknown;
      hashscan?: unknown;
    } | null;
    return {
      topicId: typeof body?.topicId === "string" ? body.topicId : null,
      topicUrl: typeof body?.hashscan === "string" ? body.hashscan : null,
    };
  } catch {
    return { topicId: null, topicUrl: null };
  }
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
        const [vaultRes, topic] = await Promise.all([
          fetch(`/api/hcs/vault?${new URLSearchParams({ chain, vault })}`, { cache: "no-store" }),
          readTopic(),
        ]);
        const body = await readJson(vaultRes);
        const parsed = vaultRes.ok ? readVaultLog(body) : null;
        if (stop) return;
        if (!parsed) {
          const b = (body ?? {}) as { reason?: unknown; error?: unknown };
          const reason =
            typeof b.reason === "string"
              ? b.reason
              : typeof b.error === "string"
                ? b.error
                : `server answered ${vaultRes.status}`;
          setState((prev) => keepReady(prev, reason));
        } else {
          setState({ state: "ready", log: parsed.log, skipped: parsed.skipped, ...topic });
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
