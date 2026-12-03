/**
 * `simulate_move` against a real chain: the exact move transaction, sent with eth_call from the agent wallet.
 * `prepare` builds the calldata once with `encodeMove`; the same prepared bytes are simulated here and handed to the
 * executor (T8), so what Nyx simulated is what goes out. A revert returns its data for `decodeRevert`; any other RPC
 * failure is thrown.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import type { MoveIntent, MoveSimulator, PreparedMove, SimulationResult } from "./ports.ts";
import { revertDataFromError } from "./revert.ts";

export interface MoveCall {
  to: Hex;
  data: Hex;
  value?: bigint;
}

/** The part of a viem PublicClient the simulator uses. */
export interface CallClient {
  call(args: { account: Hex; to: Hex; data: Hex; value?: bigint }): Promise<unknown>;
}

export interface ChainSimulatorOptions {
  clients: Partial<Record<ChainKey, CallClient>>;
  /** Builds the vault's move transaction (DES-816 ABI). */
  encodeMove(intent: MoveIntent): MoveCall | Promise<MoveCall>;
}

export function chainSimulator(options: ChainSimulatorOptions): MoveSimulator {
  return {
    async prepare(intent: MoveIntent): Promise<PreparedMove> {
      const tx = await options.encodeMove(intent);
      return { intent, to: tx.to, data: tx.data, value: String(tx.value ?? 0n) };
    },
    async simulate(move: PreparedMove): Promise<SimulationResult> {
      const { chain, from } = move.intent;
      const client = options.clients[chain];
      if (!client) throw new Error(`no RPC client for ${chain}`);
      const value = BigInt(move.value);
      try {
        await client.call({ account: from, to: move.to, data: move.data, ...(value > 0n ? { value } : {}) });
        return { ok: true, gasUsed: null };
      } catch (error) {
        const data = revertDataFromError(error);
        if (data) return { ok: false, data };
        throw error;
      }
    },
  };
}
