import { CoinGeckoShapeError } from "./client.ts";
import { solanaAddress } from "./parse.ts";
import { ORCA_SOL_USDC, type PoolRef, poolDecimals } from "./pools.ts";
import { humanLiquidity, SOL_USDC_DECIMALS, type TokenDecimals } from "./scoring/math.ts";
import { base58, getAccount, type RpcFetch, readAccount, requireAccount } from "./solana-rpc.ts";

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
  /** Token B per token A from sqrt_price, after decimals: USDC per SOL (or per JUP). */
  price: number;
  tickCurrent: number;
  mintA: string;
  mintB: string;
}

export interface WhirlpoolOptions {
  pool?: PoolRef;
  rpcUrl?: string;
  fetch?: RpcFetch;
  now?: () => number;
  /** Defaults to the pool's own (`poolDecimals`). */
  decimals?: TokenDecimals;
}

export async function getWhirlpoolState(options: WhirlpoolOptions = {}): Promise<WhirlpoolState> {
  const pool = options.pool ?? ORCA_SOL_USDC;
  const address = solanaAddress(pool.address, "pool");
  const read = await getAccount(address, {
    ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const state = whirlpoolFrom(read, options.decimals ?? poolDecimals(pool));
  // Price and liquidity are read as base per quote with the base's decimals first: a pool the other way round would
  // come out inverted and mis-scaled.
  if (state.mintA !== pool.base.mint || state.mintB !== pool.quote.mint) {
    throw new CoinGeckoShapeError(
      `${address}: token A/B are ${state.mintA}/${state.mintB}, expected ${pool.base.mint}/${pool.quote.mint}`,
    );
  }
  return state;
}

export function readWhirlpool(
  body: unknown,
  address: string,
  readAt: string,
  decimals: TokenDecimals = SOL_USDC_DECIMALS,
): WhirlpoolState {
  return whirlpoolFrom(readAccount(body, address, readAt), decimals);
}

function whirlpoolFrom(
  read: ReturnType<typeof readAccount>,
  decimals: TokenDecimals = SOL_USDC_DECIMALS,
): WhirlpoolState {
  const { address, slot, readAt } = read;
  const { owner, data } = requireAccount(read);
  if (owner !== WHIRLPOOL_PROGRAM_ID) throw new CoinGeckoShapeError(`${address} is not a Whirlpool (owner ${owner})`);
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
