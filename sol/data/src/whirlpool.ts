import { CoinGeckoShapeError } from "./client.ts";
import { arr, num, obj, solanaAddress, str } from "./parse.ts";
import { ORCA_SOL_USDC, type PoolRef } from "./pools.ts";
import { humanLiquidity, SOL_USDC_DECIMALS, type TokenDecimals } from "./scoring/math.ts";

/**
 * The mainnet Whirlpool account's live state, read with one `getAccountInfo` call (read only; nothing is sent). CoinGecko
 * has no pool liquidity, and the fee share needs the pool's active liquidity, so the scorer reads it here (DES-964).
 *
 * Layout (Orca whirlpool program, `Whirlpool` account, after the 8-byte discriminator): whirlpools_config 32 @8,
 * whirlpool_bump 1 @40, tick_spacing u16 @41, fee_tier_index_seed 2 @43, fee_rate u16 @45 (millionths),
 * protocol_fee_rate u16 @47, liquidity u128 @49, sqrt_price u128 Q64.64 @65, tick_current_index i32 @81,
 * protocol_fee_owed_a u64 @85, protocol_fee_owed_b u64 @93, token_mint_a @101, token_vault_a @133,
 * fee_growth_global_a u128 @165, token_mint_b @181.
 */

export const SOLANA_MAINNET_RPC = "https://api.mainnet-beta.solana.com";
export const WHIRLPOOL_PROGRAM_ID = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";

export interface WhirlpoolState {
  address: string;
  /** Slot the account was read at. */
  slot: number;
  /** ISO time we read it. */
  readAt: string;
  tickSpacing: number;
  /** Fee as a fraction (0.0004). */
  feeRate: number;
  /** Active liquidity at the current tick, raw u128 as a decimal string. */
  liquidityRaw: string;
  /** The same in the human units the scorer uses. */
  liquidity: number;
  /** USDC per SOL from sqrt_price. */
  price: number;
  tickCurrent: number;
  mintA: string;
  mintB: string;
}

/** A JSON-RPC POST; tests pass one that answers from a recording. */
export type RpcFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface WhirlpoolOptions {
  pool?: PoolRef;
  rpcUrl?: string;
  fetch?: RpcFetch;
  now?: () => number;
  decimals?: TokenDecimals;
}

export async function getWhirlpoolState(options: WhirlpoolOptions = {}): Promise<WhirlpoolState> {
  const pool = options.pool ?? ORCA_SOL_USDC;
  const address = solanaAddress(pool.address, "pool");
  const rpcUrl = options.rpcUrl ?? SOLANA_MAINNET_RPC;
  const fetchImpl: RpcFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const res = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rpcBody(address),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`Solana RPC ${res.status}: ${text.slice(0, 200)}`);
  const readAt = new Date((options.now ?? Date.now)()).toISOString();
  const state = readWhirlpool(JSON.parse(text), address, readAt, options.decimals);
  // Price and liquidity are read as base per quote with the base's decimals first: a pool the other way round would
  // come out inverted and mis-scaled.
  if (state.mintA !== pool.base.mint || state.mintB !== pool.quote.mint) {
    throw new CoinGeckoShapeError(
      `${address}: token A/B are ${state.mintA}/${state.mintB}, expected ${pool.base.mint}/${pool.quote.mint}`,
    );
  }
  return state;
}

export function rpcBody(address: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [address, { encoding: "base64", commitment: "confirmed" }],
  });
}

export function readWhirlpool(
  body: unknown,
  address: string,
  readAt: string,
  decimals: TokenDecimals = SOL_USDC_DECIMALS,
): WhirlpoolState {
  const root = obj(body, "rpc");
  if (root.error !== undefined) throw new Error(`Solana RPC error: ${JSON.stringify(root.error).slice(0, 200)}`);
  const result = obj(root.result, "rpc.result");
  const slot = num(obj(result.context, "rpc.result.context").slot, "slot");
  if (result.value === null) throw new CoinGeckoShapeError(`no account at ${address}`);
  const value = obj(result.value, "rpc.result.value");
  const owner = str(value.owner, "owner");
  if (owner !== WHIRLPOOL_PROGRAM_ID) throw new CoinGeckoShapeError(`${address} is not a Whirlpool (owner ${owner})`);
  const data = Buffer.from(str(arr(value.data, "data")[0], "data[0]"), "base64");
  if (data.length < 213) throw new CoinGeckoShapeError(`Whirlpool account too short (${data.length} bytes)`);
  const u128 = (o: number) => data.readBigUInt64LE(o) + (data.readBigUInt64LE(o + 8) << 64n);
  const liquidityRaw = u128(49);
  const sqrtPrice = Number(u128(65)) / 2 ** 64;
  return {
    address,
    slot,
    readAt,
    tickSpacing: data.readUInt16LE(41),
    feeRate: data.readUInt16LE(45) / 1_000_000,
    liquidityRaw: liquidityRaw.toString(),
    liquidity: humanLiquidity(liquidityRaw, decimals),
    price: sqrtPrice ** 2 * 10 ** (decimals.decimalsA - decimals.decimalsB),
    tickCurrent: data.readInt32LE(81),
    mintA: base58(data.subarray(101, 133)),
    mintB: base58(data.subarray(181, 213)),
  };
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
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
