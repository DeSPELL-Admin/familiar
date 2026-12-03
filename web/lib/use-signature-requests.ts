"use client";

import type { ChainKey } from "@familiar/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { isLive, listSignatureRequests, type SignatureRequest } from "./signatures.ts";

export type SignatureRequestsState =
  | { state: "idle" }
  | { state: "loading" }
  /** The executor is off or the server is not running: the screen shows no live card. */
  | { state: "off"; reason: string }
  | { state: "ready"; requests: SignatureRequest[] };

/** Faster while a card can still change (an answer on its way, a wait running); slower when every card is settled. */
const LIVE_MS = 3000;
const IDLE_MS = 15_000;

/**
 * The vault's signature requests from the executor, read again on a timer. `enabled` is false for the demo vault and
 * vaults made in simulation: the executor knows neither. `put` takes a record an answer returned, so the card shows it
 * at once instead of after the next read.
 */
export function useSignatureRequests(
  chain: ChainKey,
  vault: string,
  enabled: boolean,
): SignatureRequestsState & { put(record: SignatureRequest): void } {
  const [state, setState] = useState<SignatureRequestsState>(enabled ? { state: "loading" } : { state: "idle" });
  const poke = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) {
      setState({ state: "idle" });
      return;
    }
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setState({ state: "loading" });
    const read = async () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const answer = await listSignatureRequests(chain, vault);
      if (stop) return;
      let live = false;
      if (answer.ok) {
        live = answer.value.some(isLive);
        setState({ state: "ready", requests: answer.value });
      } else {
        // A failed re-read keeps the cards already shown.
        setState((prev) => (prev.state === "ready" ? prev : { state: "off", reason: answer.error }));
      }
      timer = setTimeout(() => void read(), live ? LIVE_MS : IDLE_MS);
    };
    poke.current = () => void read();
    void read();
    return () => {
      stop = true;
      poke.current = () => {};
      if (timer) clearTimeout(timer);
    };
  }, [chain, vault, enabled]);

  const put = useCallback((record: SignatureRequest) => {
    setState((prev) =>
      prev.state === "ready"
        ? { state: "ready", requests: prev.requests.map((r) => (r.id === record.id ? record : r)) }
        : prev,
    );
    // Follow it at the live pace from now on.
    poke.current();
  }, []);

  return { ...state, put };
}
