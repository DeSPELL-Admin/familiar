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

/**
 * Adds up a vault's fees across moves. Closing the position collects its fees, and every move closes it and opens a
 * new range, so when the range changes the last uncollected amount seen was collected into the vault. (A fall in the
 * USD amount alone is no sign: it is valued at the pool price, which moves.) Fees earned between the last read and the
 * collection are missed, so the total errs low. Kept in the state file with the agent's store
 * (SOL_AGENT_STATE_DIR); without one a restart starts from the position's uncollected fees.
 */
export class FeeTotals implements VaultProgram {
  readonly #inner: VaultProgram;
  readonly #seen = new Map<
    string,
    { uncollected: number; collected: number; range: string; readAt: string; open?: boolean }
  >();

  constructor(inner: VaultProgram) {
    this.#inner = inner;
  }

  /** For the state file: the fees collected so far, so the total does not restart with the agent. */
  dump(): [string, { uncollected: number; collected: number; range: string; readAt: string; open?: boolean }][] {
    return [...this.#seen];
  }

  restore(
    saved: [string, { uncollected: number; collected: number; range: string; readAt: string; open?: boolean }][],
  ): void {
    for (const [vault, seen] of saved) this.#seen.set(vault, { ...seen });
  }

  async read(vault: string, options?: { view?: boolean }): Promise<VaultState> {
    const state = await this.#inner.read(vault, options);
    const range = `${state.range.lower}:${state.range.upper}`;
    const prev = this.#seen.get(vault);
    // An older state (a view's last good read during an RPC outage, or a slow read landing late) must not look like
    // a move back: it changes nothing, and shows the latest total.
    if (prev && state.readAt < prev.readAt) return { ...state, feesUsd: prev.collected + prev.uncollected };
    const open = state.positionOpen !== false;
    const seen = prev ?? { uncollected: state.feesUsd, collected: 0, range, readAt: state.readAt, open };
    // A move collects the position's fees (a new range), and so does a close (DES-991): it keeps the last range, but
    // the position goes. A saved total from before this field counts as open.
    if (range !== seen.range || (seen.open !== false && !open)) seen.collected += seen.uncollected;
    seen.uncollected = state.feesUsd;
    seen.range = range;
    seen.readAt = state.readAt;
    seen.open = open;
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

  blockTime(signature: string): Promise<string | null> {
    return this.#inner.blockTime(signature);
  }
}

/** The most vaults one agent runs; the rest wait (each costs RPC reads, agent fees and model calls per meeting). */
export const MAX_VAULTS = 25;

/**
 * The vaults to run, out of the chain's vaults that name this agent key. Anyone can create a vault naming any agent,
 * so a listed vault is run only when it is on one of our pools (the market data, reference price and token checks
 * have a profile for those pools alone, DES-991), and at most `max` of them. A vault keeps its place once admitted, so new vaults (spam included)
 * only fill free places and never push out one already running; it leaves when it is no longer listed. A vault's pool
 * never changes, so each is read once; a failed read leaves it out until the next list.
 */
export function enrolledVaults(options: {
  list: () => Promise<string[]>;
  poolOf: (vault: string) => Promise<string>;
  pools: ReadonlySet<string>;
  max?: number;
  onSkip?: (vault: string, why: string) => void;
}): () => Promise<string[]> {
  const verdict = new Map<string, boolean>();
  const max = options.max ?? MAX_VAULTS;
  let admitted: string[] = [];
  return async () => {
    const listed = await options.list();
    const onChain = new Set(listed);
    admitted = admitted.filter((v) => onChain.has(v));
    for (const vault of listed) {
      if (admitted.includes(vault)) continue;
      // Full: no place to give, so its pool is not read.
      if (admitted.length >= max) {
        if (verdict.get(vault) !== false) options.onSkip?.(vault, `over the ${max}-vault limit`);
        continue;
      }
      let ok = verdict.get(vault);
      if (ok === undefined) {
        try {
          ok = options.pools.has(await options.poolOf(vault));
          verdict.set(vault, ok);
          if (!ok) options.onSkip?.(vault, "not on our pools");
        } catch {
          continue;
        }
      }
      if (ok) admitted.push(vault);
    }
    return [...admitted];
  };
}
