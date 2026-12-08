import { DEVNET_TEST_USDC_MINT } from "../src/pools.ts";

/**
 * Real tokens the safety check is shown on (DES-969), besides the vault's own (pools.ts).
 *
 * - usdt: Tether's USDT. Tether can mint and freeze it, and it is not on our known-token list, so it blocks.
 * - usdcLookalike: a mainnet token whose own symbol is "USDC" (name "USD Coin") but is not USDC's mint. It has no
 *   authorities; only the same-symbol check stops it, as in the design's safety scene. Found with GeckoTerminal's
 *   pool search for "USDC" on Solana, 2026-12-08.
 * - devnetUsdc: our devnet test USDC (sol/devnet/deployments/devnet.json): mint authority removed, no freeze authority.
 */
export const SAFETY_EXAMPLES = {
  usdt: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  usdcLookalike: "5vJmAfBjsS6wEHcgQGNm69P3fbyPmUU1dVfE5j1rraVZ",
  devnetUsdc: DEVNET_TEST_USDC_MINT,
} as const;
