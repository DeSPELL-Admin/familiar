/**
 * `simulate_move` against a real chain: the exact move transaction, sent with eth_call from the agent wallet.
 * The calldata comes from `encodeMove`, the same encoder the executor (T8) sends with, so Nyx simulates the transaction
 * that would actually go out. A revert returns its data for `decodeRevert`; any other RPC failure is thrown.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import type { MoveIntent, MoveSimulator, SimulationResult } from "./ports.ts";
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
    async simulate(intent: MoveIntent): Promise<SimulationResult> {
      const client = options.clients[intent.chain];
      if (!client) throw new Error(`no RPC client for ${intent.chain}`);
      const tx = await options.encodeMove(intent);
      try {
        await client.call({ account: intent.from, ...tx });
        return { ok: true, gasUsed: null };
      } catch (error) {
        const data = revertDataFromError(error);
        if (data) return { ok: false, data };
        throw error;
      }
    },
  };
}
