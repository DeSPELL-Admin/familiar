/**
 * TEMPORARY (DES-991): the sol/data (DES-963) exports this branch builds on, until that branch merges. Each comes
 * from the package when it exports it; this file goes away on the rebase onto it.
 */
import * as data from "@familiar/sol-data";

type Loose = Record<string, unknown>;

/** sol/data `ORCA_JUP_USDC` (963: Orca 4Ui9…3szP, 0.04%, tick spacing 4, JUP 6 / USDC 6). */
export const ORCA_JUP_USDC: data.PoolRef = ((data as Loose).ORCA_JUP_USDC as data.PoolRef | undefined) ?? {
  network: data.SOLANA_NETWORK,
  address: "4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP",
  dex: "orca",
  name: "JUP / USDC",
  base: {
    symbol: "JUP",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    decimals: 6,
    coinId: "jupiter-exchange-solana",
  } as data.PoolRef["base"],
  quote: { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 } as data.PoolRef["quote"],
  feeRate: 0.0004,
  tickSpacing: 4,
};

/** sol/data `samplesFileFor(coinId, solFile)` (963): SOL keeps its file, another coin a sibling per coin. */
export function samplesFileFor(coinId: string, solFile: string): string {
  const fromData = (data as Loose).samplesFileFor as ((c: string, f: string) => string) | undefined;
  if (fromData) return fromData(coinId, solFile);
  if (coinId === "solana") return solFile;
  // Another coin never gets SOL's file, whatever its name ends with.
  const stem = solFile.endsWith(".jsonl") ? solFile.slice(0, -".jsonl".length) : solFile;
  return `${stem}-${coinId}.jsonl`;
}
