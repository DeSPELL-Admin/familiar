"use client";

import type { ChainKey } from "@familiar/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPoller } from "./poller.ts";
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
    setState({ state: "loading" });
    const poller = createPoller({
      read: () => listSignatureRequests(chain, vault),
      apply: (answer) => {
        if (!answer.ok) {
          // A failed re-read keeps the cards already shown.
          setState((prev) => (prev.state === "ready" ? prev : { state: "off", reason: answer.error }));
          return IDLE_MS;
        }
        setState({ state: "ready", requests: answer.value });
        return answer.value.some(isLive) ? LIVE_MS : IDLE_MS;
      },
    });
    poke.current = poller.poke;
    poller.poke();
    return () => {
      poller.stop();
      poke.current = () => {};
    };
  }, [chain, vault, enabled]);

  const put = useCallback((record: SignatureRequest) => {
    setState((prev) =>
      prev.state === "ready"
        ? {
            state: "ready",
            // A request made on this screen ("Adjust the range") is new to the list: it goes first, as the newest.
            requests: prev.requests.some((r) => r.id === record.id)
              ? prev.requests.map((r) => (r.id === record.id ? record : r))
              : [record, ...prev.requests],
          }
        : prev,
    );
    // Follow it at the live pace from now on.
    poke.current();
  }, []);

  return { ...state, put };
}
