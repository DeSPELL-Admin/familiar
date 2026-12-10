import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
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
export type PauseStep = "no-wallet" | "not-owner" | "signing" | "done" | "failed";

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
    case "done":
      return next ? PAUSED_LINE : "Council resumed. Moves inside your tiers go on their own again.";
    case "failed":
      return `The council didn’t ${verb}${detail ? `: ${detail}` : "."}`;
  }
}

/** Why nothing moves alone while paused: the thread's paused card and the line after a pause both say it. */
export const PAUSED_LINE =
  "Council paused. Nothing moves alone until you resume: meetings still run, and any move they want waits for your signature.";
