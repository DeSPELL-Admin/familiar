import type { VaultView } from "./api-types.ts";
import { type Goal, goalBody, LOSS_LIMITS } from "./goal.ts";
import { ownerPost } from "./owner-sign.ts";

/** How often, and how many times, to ask whether the agent has seen a new vault (it re-reads its list every 15 s). */
export const KNOWN_GAP_MS = 5_000;
export const KNOWN_TRIES = 12;

export type GoalSave =
  | { ok: true; goal: VaultView["goal"] }
  /** `unknown`: the agent hasn't seen the vault yet. `rejected`: the owner closed Phantom. `refused`: the web or the
   * agent turned the write down (stale or reused signature, not the owner, a value off the list). `failed`: no answer
   * or the wallet failed. `stopped`: the page went away first; nothing was asked. */
  | { ok: false; why: "unknown" | "rejected" | "refused" | "failed" | "stopped"; detail?: string };
// `refused` is the web's owner check (403): the signature was over two minutes old when it arrived (Phantom left open),
// already used, or not the vault owner's. A value off the list (400) or an unknown vault (404) is `failed`.

/**
 * Saves the goal the owner picked on /new with the agent (DES-1000): the chain keeps none. Waits until the agent knows
 * the new vault (a GET, nothing signed), because the web's owner check asks the agent who owns it and a signature is
 * spent once checked. Then one Phantom message signature (no transaction, no fee) carries the goal. `signal` stops it
 * (the page left): no Phantom prompt comes after that. `onSigning` runs just before Phantom is asked.
 */
export async function saveOwnerGoal(o: {
  vault: string;
  goal: Goal;
  owner: string;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  onSigning?: () => void;
}): Promise<GoalSave> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const path = `/vaults/${encodeURIComponent(o.vault)}`;
  const stopped = { ok: false, why: "stopped" } as const;

  let known = false;
  for (let i = 0; i < KNOWN_TRIES && !known; i++) {
    if (i > 0) await wait(KNOWN_GAP_MS);
    if (o.signal?.aborted) return stopped;
    const res = await fetchImpl(`/api/agent${path}`, { cache: "no-store" }).catch(() => null);
    known = res?.ok === true;
  }
  if (o.signal?.aborted) return stopped;
  if (!known) return { ok: false, why: "unknown" };

  // Only the wallet's own answer to the prompt counts as the owner turning it down.
  let walletError: { error: unknown } | null = null;
  const sign = async (message: Uint8Array) => {
    if (o.signal?.aborted) throw new Error("stopped");
    o.onSigning?.();
    try {
      return await o.signMessage(message);
    } catch (error) {
      walletError = { error };
      throw error;
    }
  };
  let res: Response;
  try {
    res = await ownerPost(`${path}/goal`, goalBody(o.goal), o.owner, sign, fetchImpl);
  } catch (error) {
    if (o.signal?.aborted) return stopped;
    const e: unknown = walletError ? (walletError as { error: unknown }).error : error;
    if (walletError && isRejection(e)) return { ok: false, why: "rejected" };
    return { ok: false, why: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.ok && json && typeof json.maxBehindHold === "number") return { ok: true, goal: json as VaultView["goal"] };
  const detail = typeof json?.error === "string" ? json.error : `HTTP ${res.status}`;
  return { ok: false, why: res.status === 403 ? "refused" : "failed", detail };
}

/** Phantom (and the adapter) report a user's "Cancel" this way (as lib/devnet-vault-client.ts reads it). */
function isRejection(error: unknown): boolean {
  const e = error as { name?: string; message?: string; code?: number; error?: { code?: number } } | null;
  if (!e) return false;
  if (e.code === 4001 || e.error?.code === 4001) return true;
  return /reject|cancel|declin/i.test(`${e.message ?? ""}`);
}

/** What the council says once saving the goal ends. Until it is saved the agent goes on using −3%. */
export function goalSaveLine(r: GoalSave, goal: Goal): { agent: "nyx" | "kit"; mood?: "alert"; text: string } {
  const limit = LOSS_LIMITS[goal.loss]?.[0] ?? "−3%";
  if (r.ok)
    return { agent: "nyx", text: `Goal saved. From the next meeting I hold us to ${limit} behind just holding.` };
  const retry = "Until it’s saved we use −3%. Press Save goal to try again.";
  if (r.why === "stopped") return { agent: "kit", text: `Your goal isn’t saved yet. ${retry}` };
  if (r.why === "rejected") return { agent: "kit", text: `No message signed, so your goal isn’t saved yet. ${retry}` };
  if (r.why === "unknown")
    return { agent: "kit", text: `We haven’t picked up your new vault yet, so your goal isn’t saved. ${retry}` };
  if (r.why === "refused")
    return {
      agent: "kit",
      mood: "alert",
      text: `Your goal didn’t save: the signature was too old by the time it arrived, already used, or not from the account that owns the vault. ${retry}`,
    };
  return { agent: "kit", mood: "alert", text: `Your goal didn’t save (${r.detail ?? "no answer"}). ${retry}` };
}
