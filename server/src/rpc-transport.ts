/**
 * The server's RPC transport: viem's `http`, asking again when a node that is behind the chain head turns a request
 * down.
 *
 * A public RPC such as sepolia.unichain.org spreads calls over nodes a few blocks apart, so the head one call returns
 * can be ahead of the node that takes the next. That node answers a read pinned to that block with "block not found"
 * (`eth_call`, -32001), `null` (`eth_getBlockByNumber`) or "block range extends beyond current head block"
 * (`eth_getLogs`, -32602). viem does not retry either code, so a meeting reading its vault at the head failed, and the
 * collector's polls failed in bursts. Another try a moment later reaches a node that has the block.
 */
import { type HttpTransportConfig, http, type Transport } from "viem";

/** Waits before each new try of a request a lagging node turned down, ms: three more tries over 3.5 s. */
export const LAG_RETRY_WAITS_MS: readonly number[] = [500, 1000, 2000];

const LAGGING = /block not found|header not found|beyond current head/i;

/** Whether a node turned the request down for not having the block yet. */
export function fromLaggingNode(error: unknown): boolean {
  return error instanceof Error && LAGGING.test(error.message);
}

/** `eth_getBlockByNumber` for a block number (not a tag such as "latest"): null means the node does not have it yet. */
function asksForBlock(method: string, params: unknown): boolean {
  return (
    method === "eth_getBlockByNumber" &&
    Array.isArray(params) &&
    typeof params[0] === "string" &&
    /^0x[0-9a-f]+$/i.test(params[0])
  );
}

export interface LagRetryOptions {
  waitsMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

/** Wraps a transport so requests a lagging node turned down are asked again after `waitsMs`. */
export function retryLaggingNode(base: Transport, options: LagRetryOptions = {}): Transport {
  const waits = options.waitsMs ?? LAG_RETRY_WAITS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return (args) => {
    const inner = base(args);
    const request = async (call: { method: string; params?: unknown }, callOptions?: unknown) => {
      for (let attempt = 0; ; attempt++) {
        const wait = waits[attempt];
        try {
          const result: unknown = await inner.request(call as never, callOptions as never);
          if (result !== null || wait === undefined || !asksForBlock(call.method, call.params)) return result;
        } catch (error) {
          if (wait === undefined || !fromLaggingNode(error)) throw error;
        }
        await sleep(wait);
      }
    };
    return { ...inner, request: request as typeof inner.request };
  };
}

/** viem's `http(url)` that asks again when a lagging node turns a request down. */
export function rpcTransport(url?: string, config?: HttpTransportConfig): Transport {
  return retryLaggingNode(http(url, config));
}
