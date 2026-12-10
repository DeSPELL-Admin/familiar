import { decodeVault } from "@familiar/sol-program";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { vaultInstruction } from "./vault-tx.ts";

/**
 * The owner pauses or resumes the council (DES-1027): the program's `set_paused`, signed by the owner alone. While the
 * vault is paused the program refuses every agent-signed move (AgentPaused), so the agent turns each move a meeting
 * wants into a signature request for the owner instead.
 */
export function setPausedInstruction(owner: PublicKey, vault: PublicKey, paused: boolean): TransactionInstruction {
  return vaultInstruction("set_paused", { paused }, { authority: owner, vault });
}

/** Where a pause or resume stands. */
export type PauseStep = "no-wallet" | "not-owner" | "signing" | "checking" | "done" | "failed";

/** What the vault screen says at each step; `next` is the state asked for (true: pause). */
export function pauseLine(next: boolean, step: PauseStep, detail = ""): string {
  const verb = next ? "pause" : "resume";
  switch (step) {
    case "no-wallet":
      return `Connect the vault owner’s Phantom wallet to ${verb} the council.`;
    case "not-owner":
      return `Only the vault’s owner can ${verb} the council, and the connected wallet isn’t it.`;
    case "signing":
      return `${next ? "Pausing" : "Resuming"} the council · confirm in Phantom…`;
    case "checking":
      return `The ${verb} was sent, but its confirmation didn’t come back · checking the vault…`;
    case "done":
      return next ? PAUSED_LINE : "Council resumed. Moves inside your tiers go on their own again.";
    case "failed":
      return `The council didn’t ${verb}${detail ? `: ${detail}` : "."}`;
  }
}

/** Why nothing moves alone while paused: the thread's paused card and the line after a pause both say it. */
export const PAUSED_LINE =
  "Council paused. Nothing moves alone until you resume: meetings still run, and any move they want waits for your signature.";

/** A line about a pause or resume (`next`, true: pause) at one step; `tx` once it landed and its signature is known. */
export interface PauseNote {
  next: boolean;
  step: PauseStep;
  tx?: string;
}

/**
 * Whether a line still fits the vault (DES-1027 review): a landed pause or resume speaks only while the vault is in
 * that state, so a resume from another tab doesn't leave "Council paused" on a running vault, nor the reverse; a
 * failed one only while the vault is not, so a send that landed after all (or a pause from another tab) doesn't leave
 * "didn't pause" beside the Paused card.
 */
export function pauseNoteFits(note: PauseNote, paused: boolean): boolean {
  if (note.step === "done") return note.next === paused;
  if (note.step === "failed") return note.next !== paused;
  return true;
}

/** A pause or resume this tab saw land, held over the agent's read of the vault until that read agrees. */
export interface LocalPause {
  paused: boolean;
  at: number;
}

/** How long a landed pause or resume is held without the agent's read agreeing: past it, the agent's read wins. */
export const LOCAL_PAUSE_MS = 60_000;

/** The state the screen shows: this tab's landed pause or resume for a minute at most, else the agent's read. */
export function shownPaused(agent: boolean, local: LocalPause | null, now: number): boolean {
  return local && now - local.at < LOCAL_PAUSE_MS ? local.paused : agent;
}

/** The vault account's paused flag as the chain has it now, or null when the account can't be read. */
export async function pausedOnChain(connection: Connection, vault: PublicKey): Promise<boolean | null> {
  const info = await connection.getAccountInfo(vault, "confirmed");
  return info ? decodeVault(info.data).paused : null;
}

/**
 * After a send whose confirmation failed (`landedUnknown`): whether the vault shows the state asked for, read a few
 * times a few seconds apart. A read that fails counts as not yet.
 */
export async function landedAfterAll(
  read: () => Promise<boolean | null>,
  next: boolean,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  tries = 3,
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (i > 0) await wait(3_000);
    if ((await read().catch(() => null)) === next) return true;
  }
  return false;
}
