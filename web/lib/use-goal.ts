"use client";

import type { ChainKey } from "@familiar/shared";
import { useCallback, useEffect, useState } from "react";
import { type GoalApplied, type GoalView, readGoal } from "./goals.ts";

/** The server measures each vault against its goal once a minute; the card reads it as often. */
const EVERY_MS = 60_000;

export type GoalState = { state: "loading" } | { state: "off"; reason: string } | { state: "ready"; view: GoalView };

/**
 * The vault's goal and where it stands (DES-932), read from `/api/goal` every minute while `enabled` (a vault the server
 * watches). `put` shows a goal just applied without waiting for the next read.
 */
export function useGoal(chain: ChainKey, vault: string, enabled: boolean) {
  const [goal, setGoal] = useState<GoalState>(
    enabled ? { state: "loading" } : { state: "off", reason: "not on chain" },
  );

  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const read = async () => {
      const answer = await readGoal(chain, vault);
      if (stop) return;
      if (answer.ok) setGoal({ state: "ready", view: answer.value });
      // A failed read keeps the last view: the card shows the last measure rather than going blank.
      else setGoal((g) => (g.state === "ready" ? g : { state: "off", reason: answer.error }));
    };
    void read();
    const timer = setInterval(() => void read(), EVERY_MS);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [chain, vault, enabled]);

  const put = useCallback((set: GoalApplied) => {
    setGoal((g) => ({
      state: "ready",
      view: {
        record: set.record,
        status: set.status,
        rules: set.rules,
        ready: g.state === "ready" ? g.view.ready : true,
      },
    }));
  }, []);
  return { goal, put };
}
