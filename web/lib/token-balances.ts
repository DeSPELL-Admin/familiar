import type { Hex } from "@familiar/shared";
import { decodeFunctionResult, encodeFunctionData, formatUnits } from "viem";
import { CHAIN_PARAMS } from "./chain-params.ts";
import type { Amounts } from "./deposit.ts";
import { type PoolDeployment, TOKEN_ABI } from "./onchain.ts";

/**
 * The owner's balances of the pool's two tokens [base, quote], in screen units. Read from the chain's public RPC, not
 * through MetaMask, so they show whichever network MetaMask is on. Rejects when the RPC can't answer.
 */
export async function readTokenBalances(
  d: PoolDeployment,
  owner: Hex,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<Amounts> {
  const tokens = [d.baseToken, d.quoteToken] as const;
  const data = encodeFunctionData({ abi: TOKEN_ABI, functionName: "balanceOf", args: [owner] });
  const res = await fetcher(CHAIN_PARAMS[d.chain].rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(
      tokens.map((to, id) => ({ jsonrpc: "2.0", id, method: "eth_call", params: [{ to, data }, "latest"] })),
    ),
  });
  if (!res.ok) throw new Error(`the RPC answered ${res.status}`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error("the RPC did not answer the batch");
  const units = tokens.map((_, id) => {
    const answer = body.find((x) => typeof x === "object" && x !== null && (x as { id?: unknown }).id === id) as
      | { result?: unknown }
      | undefined;
    if (typeof answer?.result !== "string") throw new Error("the RPC did not return a balance");
    return decodeFunctionResult({ abi: TOKEN_ABI, functionName: "balanceOf", data: answer.result as Hex });
  });
  return [Number(formatUnits(units[0] ?? 0n, d.baseDecimals)), Number(formatUnits(units[1] ?? 0n, d.quoteDecimals))];
}
