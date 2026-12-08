/**
 * The vault program on chain (DES-961): sol/program's `SolanaVaultProgram` behind the agent's `VaultProgram` port.
 *
 * sol/program repeats the port's types so it does not depend on sol/agent; the assignments below fail to compile when
 * the two drift apart. Fees: the adapter reports the open position's uncollected fees, which drop to zero each time a
 * move closes the position and collects them, so the vault's earned fees are added up here.
 */
import type { ProgramErrorName as ChainErrorName } from "@familiar/sol-program";
import { SolanaVaultProgram, type SolanaVaultProgramOptions } from "@familiar/sol-program/vault-program";
import type { PreparedTx, ProgramAction, SimulationResult, VaultProgram, VaultState } from "./ports.ts";
import type { ProgramErrorName } from "./types.ts";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** The agent's error names are the program's, all of them. */
export const ERROR_NAMES_MATCH: Same<ChainErrorName, ProgramErrorName> = true;

/** The adapter fits the port as it is. */
export function chainProgram(options: SolanaVaultProgramOptions): VaultProgram {
  const program: VaultProgram = new SolanaVaultProgram(options);
  return program;
}

/** Below this, a fall in uncollected fees is rounding, not a collection. */
const FEE_EPSILON_USD = 0.005;

/**
 * Adds up a vault's fees across moves: when the uncollected fees fall, the last amount seen was collected into the
 * vault. Fees earned between the last read and the collection are missed, so the total errs low. In memory, like the
 * agent's store: a restart starts from the position's uncollected fees.
 */
export class FeeTotals implements VaultProgram {
  readonly #inner: VaultProgram;
  readonly #seen = new Map<string, { uncollected: number; collected: number }>();

  constructor(inner: VaultProgram) {
    this.#inner = inner;
  }

  async read(vault: string, options?: { view?: boolean }): Promise<VaultState> {
    const state = await this.#inner.read(vault, options);
    const seen = this.#seen.get(vault) ?? { uncollected: state.feesUsd, collected: 0 };
    if (state.feesUsd < seen.uncollected - FEE_EPSILON_USD) seen.collected += seen.uncollected;
    seen.uncollected = state.feesUsd;
    this.#seen.set(vault, seen);
    return { ...state, feesUsd: seen.collected + state.feesUsd };
  }

  list(): Promise<string[]> {
    return this.#inner.list();
  }

  prepare(
    vault: string,
    action: ProgramAction,
    signer: "agent" | "owner",
    reference: Parameters<VaultProgram["prepare"]>[3],
  ): Promise<PreparedTx> {
    return this.#inner.prepare(vault, action, signer, reference);
  }

  simulate(tx: PreparedTx): Promise<SimulationResult> {
    return this.#inner.simulate(tx);
  }

  send(tx: PreparedTx): Promise<{ signature: string }> {
    return this.#inner.send(tx);
  }

  confirmOwnerTx(...args: Parameters<VaultProgram["confirmOwnerTx"]>): ReturnType<VaultProgram["confirmOwnerTx"]> {
    return this.#inner.confirmOwnerTx(...args);
  }
}
