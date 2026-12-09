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
/**
 * SOL kept back when the vault already exists and only the deposit is left (after a rejected or failed deposit): rent
 * for the position and its NFT accounts and the wrapped-SOL account, and the fee (about 0.01 SOL).
 */
export const DEPOSIT_SOL_RESERVE = 0.02;

/** The devnet SPL mint each pool token is deposited from (SOL is the wallet's own lamports, wrapped by the deposit). */
const DEVNET_MINTS: Partial<Record<TokenSymbol, string>> = { USDC: DEVNET_USDC_MINT, JUP: DEVNET_JUP_MINT };

/**
 * Where the deposit card's balances came from: the connected wallet on devnet, the pool's sample numbers, or the
 * sample because the wallet's could not be read ("failed").
 */
export interface DepositBalances {
  amounts: Amounts;
  source: "wallet" | "sample" | "failed";
}

/** One balance read for an account and pool (`key`: "<owner>:<pool id>"), or its failure. */
export type WalletRead = { key: string; amounts: Amounts } | { key: string; failed: true };

type BalanceReader = Pick<Connection, "getBalance" | "getTokenAccountBalance" | "getAccountInfo">;

/**
 * One token's devnet balance in `owner`'s wallet, as much as a deposit can take: SOL less `reserve`, a test token
 * from its associated token account (the one the deposit draws from; 0 when it doesn't exist). Throws when the RPC
 * can't be read, so the caller falls back to the sample.
 */
export async function tokenBalance(
  connection: BalanceReader,
  owner: PublicKey,
  symbol: TokenSymbol,
  reserve = SOL_RESERVE,
): Promise<number> {
  if (symbol === "SOL") {
    const lamports = await connection.getBalance(owner, "confirmed");
    return Math.max(0, lamports / LAMPORTS_PER_SOL - reserve);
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
  reserve = SOL_RESERVE,
): Promise<Amounts> {
  const [a, b] = await Promise.all([
    tokenBalance(connection, owner, pool.token0, reserve),
    tokenBalance(connection, owner, pool.token1, reserve),
  ]);
  return [a, b];
}

/**
 * The balances the deposit card checks against: the wallet's, when they were read for this account and pool, else
 * the pool's sample (no wallet, simulated signing, still reading, or the RPC failed).
 */
export function depositBalances(
  pool: Pick<PoolOption, "id" | "sampleBalances"> | null,
  owner: string | null,
  read: WalletRead | null,
): DepositBalances {
  const sample = pool?.sampleBalances ?? [0, 0];
  if (!pool || !owner || read?.key !== `${owner}:${pool.id}`) return { amounts: sample, source: "sample" };
  return "failed" in read ? { amounts: sample, source: "failed" } : { amounts: read.amounts, source: "wallet" };
}

/** The pool's tokens the amounts need more of than the balances hold. */
export function shortTokens(
  amounts: Amounts,
  balances: Amounts,
  pool: Pick<PoolOption, "token0" | "token1">,
): TokenSymbol[] {
  return ([0, 1] as const).filter((i) => amounts[i] > balances[i] + 1e-12).map((i) => (i ? pool.token1 : pool.token0));
}

/**
 * The line under the deposit card: whose balances these are, and where more comes from: devnet SOL from Solana's
 * faucet, test tokens from the Familiar team (fixed-supply mints, no faucet).
 */
export function balanceNote(source: DepositBalances["source"], short: readonly TokenSymbol[], sol: boolean): string {
  if (source === "sample") return "Sample balances · connect Phantom to use your devnet balances";
  if (source === "failed") return "Couldn’t read your devnet balances · sample balances shown";
  if (short.length > 0) {
    const where = [
      ...(short.includes("SOL") ? ["devnet SOL from faucet.solana.com"] : []),
      ...(short.some((t) => t !== "SOL") ? ["test tokens from the Familiar team"] : []),
    ];
    return `Get ${where.join(" and ")}`;
  }
  return `Your devnet balances${sol ? ` · ${SOL_RESERVE} SOL kept for the vault’s rent and fees` : ""} · no real value`;
}
