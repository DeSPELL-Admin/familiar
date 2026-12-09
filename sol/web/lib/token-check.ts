import type { Stamp } from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import { hasSol, type PoolOption, shortKey, type TokenSymbol } from "./pools.ts";

/** The test JitoSOL mint on devnet (DES-968). */
export const DEVNET_JITOSOL_MINT = "8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c";

/** The test USDC mint on devnet (sol/devnet/deployments/devnet.json): fixed supply, no mint authority. */
export const DEVNET_USDC_MINT = "8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT";

/** The test JUP mint on devnet (DES-991, sol/devnet/deployments/jup-devnet.json): fixed supply, no mint authority. */
export const DEVNET_JUP_MINT = "4VkoTajARVFVcRVUP1iZbfhGieyuk5WxL65XmodVuLCb";

/**
 * The token safety check (token_safety): a token anyone can still mint or freeze could be printed away or locked
 * inside the vault, so the vault won't hold it. Run when the vault is made and again before every council.
 */

/** none: no authority. allowed: an authority we know and accept (named in `label`). blocked: stops the vault. */
export type AuthorityState = "none" | "allowed" | "blocked";

export interface Authority {
  state: AuthorityState;
  label: string;
  note?: string;
}

export interface TokenCheckRow {
  symbol: TokenSymbol;
  detail: string;
  mint: Authority;
  freeze: Authority;
  /** GeckoTerminal score on mainnet, out of 100; null for native SOL (no token account to score). */
  gtScore: number | null;
  /** Who supplied the authorities and the score; "demo" until token_safety is served. */
  stamp: Stamp;
}

const NONE: Authority = { state: "none", label: "None" };

const ROWS: Record<TokenSymbol, TokenCheckRow> = {
  SOL: {
    symbol: "SOL",
    detail: "Native SOL",
    mint: { state: "none", label: "None", note: "native token" },
    freeze: NONE,
    gtScore: null,
    stamp: DEMO_STAMP,
  },
  JUP: {
    symbol: "JUP",
    detail: `Devnet test mint ${shortKey(DEVNET_JUP_MINT)}`,
    mint: { state: "none", label: "None", note: "fixed supply" },
    freeze: NONE,
    gtScore: 84,
    stamp: DEMO_STAMP,
  },
  USDC: {
    symbol: "USDC",
    detail: `Devnet test mint ${shortKey(DEVNET_USDC_MINT)}`,
    mint: { state: "none", label: "None", note: "fixed supply · sent by the Familiar team" },
    freeze: NONE,
    gtScore: 92,
    stamp: DEMO_STAMP,
  },
  JitoSOL: {
    symbol: "JitoSOL",
    detail: `Stake pool token · devnet ${shortKey(DEVNET_JITOSOL_MINT)}`,
    mint: { state: "allowed", label: "Stake pool program", note: "mints only against staked SOL" },
    freeze: NONE,
    gtScore: 95,
    stamp: DEMO_STAMP,
  },
};

/** Every token the vault will hold: the pool's two, plus JitoSOL when idle SOL is staked. */
export function tokenCheckRows(pool: PoolOption, stakeIdleSol: boolean): TokenCheckRow[] {
  const syms: TokenSymbol[] = [pool.token0, pool.token1];
  if (stakeIdleSol && hasSol(pool)) syms.push("JitoSOL");
  return syms.map((s) => ROWS[s]);
}

/** The check passes when no token has an authority that blocks. */
export function tokenCheckPassed(rows: readonly TokenCheckRow[]): boolean {
  return rows.every((r) => r.mint.state !== "blocked" && r.freeze.state !== "blocked");
}
