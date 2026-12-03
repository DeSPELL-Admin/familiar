/**
 * `simulate_move` against a real chain: the exact move transaction, sent with eth_call from the agent wallet.
 * `prepare` builds the calldata once with `encodeMove`; the same prepared bytes are simulated here and handed to the
 * executor (T8), so what Nyx simulated is what goes out. A revert returns its data for `decodeRevert`; any other RPC
 * failure is thrown.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { concat, decodeFunctionResult, parseAbi, slice, toFunctionSelector } from "viem";
import type { MoveIntent, MovePreview, MoveSimulator, PreparedMove, SimulationResult } from "./ports.ts";
import { revertDataFromError } from "./revert.ts";

/** FamiliarVault (DES-816): the agent's move and its view twin take the same `MoveRequest`. */
export const VAULT_MOVE_ABI = parseAbi([
  "struct SwapIntent { bool zeroForOne; uint256 amountIn; uint256 minAmountOut; }",
  "struct MoveRequest { int24 tickLower; int24 tickUpper; SwapIntent swap; uint160 minSqrtPriceX96; uint160 maxSqrtPriceX96; }",
  "function rebalance(MoveRequest m)",
  "function previewRebalance(MoveRequest m) view returns (bytes violation, uint256 swapValue, uint256 vaultValue)",
]);
const [REBALANCE, PREVIEW] = VAULT_MOVE_ABI.filter((x) => x.type === "function").map((f) => toFunctionSelector(f));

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
  const clientFor = (chain: ChainKey): CallClient => {
    const client = options.clients[chain];
    if (!client) throw new Error(`no RPC client for ${chain}`);
    return client;
  };
  return {
    async prepare(intent: MoveIntent): Promise<PreparedMove> {
      const tx = await options.encodeMove(intent);
      return { intent, to: tx.to, data: tx.data, value: String(tx.value ?? 0n) };
    },
    async simulate(move: PreparedMove): Promise<SimulationResult> {
      const { chain, from } = move.intent;
      const client = clientFor(chain);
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
    /**
     * `previewRebalance` with the same `MoveRequest` the move transaction carries (same price window and swap), so the
     * vault checks exactly what would be sent.
     */
    async preview(intent: MoveIntent): Promise<MovePreview> {
      const tx = await options.encodeMove(intent);
      if (tx.data.length < 10 || slice(tx.data, 0, 4) !== REBALANCE) {
        throw new Error("the move transaction is not FamiliarVault.rebalance(MoveRequest)");
      }
      const result = await clientFor(intent.chain).call({
        account: intent.from,
        to: tx.to,
        data: concat([PREVIEW as Hex, slice(tx.data, 4)]),
      });
      const data = (result as { data?: Hex } | null)?.data;
      if (!data) throw new Error("previewRebalance returned no data");
      const [violation, swapValue, vaultValue] = decodeFunctionResult({
        abi: VAULT_MOVE_ABI,
        functionName: "previewRebalance",
        data,
      });
      return { violation, swapValue: swapValue.toString(), vaultValue: vaultValue.toString() };
    },
  };
}
