import { CoinGeckoShapeError } from "./client.ts";
import { arr, num, obj, str } from "./parse.ts";

/**
 * One read-only Solana JSON-RPC call, `getAccountInfo`, shared by the Whirlpool reader (DES-964) and the token safety
 * check (DES-969). Nothing is ever sent to a chain from this package.
 */

export const SOLANA_MAINNET_RPC = "https://api.mainnet-beta.solana.com";
export const SOLANA_DEVNET_RPC = "https://api.devnet.solana.com";

/** A JSON-RPC POST; tests pass one that answers from a recording. */
export type RpcFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface RpcOptions {
  rpcUrl?: string;
  fetch?: RpcFetch;
  now?: () => number;
}

export interface AccountRead {
  address: string;
  slot: number;
  /** ISO time we read it. */
  readAt: string;
  /** Null when no account exists at the address. */
  account: { owner: string; data: Buffer } | null;
}

export function rpcBody(address: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [address, { encoding: "base64", commitment: "confirmed" }],
  });
}

export async function getAccount(address: string, options: RpcOptions = {}): Promise<AccountRead> {
  const rpcUrl = options.rpcUrl ?? SOLANA_MAINNET_RPC;
  const fetchImpl: RpcFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const res = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rpcBody(address),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  // The URL is left out: a paid RPC URL can carry an API key.
  if (res.status !== 200) throw new Error(`Solana RPC ${res.status}: ${text.slice(0, 200)}`);
  const readAt = new Date((options.now ?? Date.now)()).toISOString();
  return readAccount(JSON.parse(text), address, readAt);
}

export function readAccount(body: unknown, address: string, readAt: string): AccountRead {
  const root = obj(body, "rpc");
  if (root.error !== undefined) throw new Error(`Solana RPC error: ${JSON.stringify(root.error).slice(0, 200)}`);
  const result = obj(root.result, "rpc.result");
  const slot = num(obj(result.context, "rpc.result.context").slot, "slot");
  if (result.value === null) return { address, slot, readAt, account: null };
  const value = obj(result.value, "rpc.result.value");
  const owner = str(value.owner, "owner");
  const data = Buffer.from(str(arr(value.data, "data")[0], "data[0]"), "base64");
  return { address, slot, readAt, account: { owner, data } };
}

/** Like `readAccount`, but a missing account is an error. */
export function requireAccount(read: AccountRead): { owner: string; data: Buffer } {
  if (read.account === null) throw new CoinGeckoShapeError(`no account at ${read.address}`);
  return read.account;
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** "EPjF…Dt1v": the short form the screens use for addresses. */
export function shortAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
}
