import { type Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { Amounts } from "./deposit.ts";
import type { PoolOption, TokenSymbol } from "./pools.ts";
import { DEVNET_JUP_MINT, DEVNET_USDC_MINT } from "./token-check.ts";
import { associatedTokenAddress } from "./vault-tx.ts";

/**
 * SOL kept back from a deposit for what creating the vault costs: rent for the vault and its token accounts, the
 * position and its NFT accounts, the wrapped-SOL account, and network fees (about 0.02 SOL). A pool whose tick arrays
 * near the range don't exist yet costs about 0.07 SOL more each; the transaction's simulation catches that rarer case.
 */
export const SOL_RESERVE = 0.05;

/** The devnet SPL mint each pool token is deposited from (SOL is the wallet's own lamports, wrapped by the deposit). */
const DEVNET_MINTS: Partial<Record<TokenSymbol, string>> = { USDC: DEVNET_USDC_MINT, JUP: DEVNET_JUP_MINT };

/** Where the deposit card's balances came from: the connected wallet on devnet, or the pool's sample numbers. */
export interface DepositBalances {
  amounts: Amounts;
  source: "wallet" | "sample";
}

type BalanceReader = Pick<Connection, "getBalance" | "getTokenAccountBalance" | "getAccountInfo">;

/**
 * One token's devnet balance in `owner`'s wallet, as much as a deposit can take: SOL less `SOL_RESERVE`, a test token
 * from its associated token account (the one the deposit draws from; 0 when it doesn't exist). Throws when the RPC
 * can't be read, so the caller falls back to the sample.
 */
export async function tokenBalance(connection: BalanceReader, owner: PublicKey, symbol: TokenSymbol): Promise<number> {
  if (symbol === "SOL") {
    const lamports = await connection.getBalance(owner, "confirmed");
    return Math.max(0, lamports / LAMPORTS_PER_SOL - SOL_RESERVE);
  }
  const mint = DEVNET_MINTS[symbol];
  if (!mint) throw new Error(`No devnet mint for ${symbol}`);
  const ata = associatedTokenAddress(new PublicKey(mint), owner);
  if ((await connection.getAccountInfo(ata, "confirmed")) === null) return 0;
  const { value } = await connection.getTokenAccountBalance(ata, "confirmed");
  return Number(value.amount) / 10 ** value.decimals;
}

/** Both of the pool's token balances in the connected wallet. */
export async function walletBalances(
  connection: BalanceReader,
  owner: PublicKey,
  pool: Pick<PoolOption, "token0" | "token1">,
): Promise<Amounts> {
  const [a, b] = await Promise.all([
    tokenBalance(connection, owner, pool.token0),
    tokenBalance(connection, owner, pool.token1),
  ]);
  return [a, b];
}

/**
 * The balances the deposit card checks against: the wallet's, when they were read for this account and pool, else
 * the pool's sample (no wallet, still reading, or the RPC failed).
 */
export function depositBalances(
  pool: Pick<PoolOption, "id" | "sampleBalances"> | null,
  owner: string | null,
  read: { key: string; amounts: Amounts } | null,
): DepositBalances {
  if (pool && owner && read?.key === `${owner}:${pool.id}`) return { amounts: read.amounts, source: "wallet" };
  return { amounts: pool?.sampleBalances ?? [0, 0], source: "sample" };
}

/** The line under the deposit card: whose balances these are, and where more test tokens come from. */
export function balanceNote(source: DepositBalances["source"], over: boolean, sol: boolean): string {
  if (source === "sample") return "Sample balances · connect Phantom to use your devnet balances";
  if (over) return "Ask the Familiar team for more devnet test tokens";
  return `Your devnet balances${sol ? ` · ${SOL_RESERVE} SOL kept for the vault’s rent and fees` : ""} · no real value`;
}
