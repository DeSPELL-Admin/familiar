import { homedir } from "node:os";
import { join } from "node:path";
import { COIN_IDS } from "../pools.ts";

/**
 * Where derivatives samples live (DES-970, per coin since DES-991): outside the repo, so checkouts can come and go.
 * Each coin has its own file, so SOL's and JUP's open interest never meet in one history.
 */

/** SOL's samples: the file the first sampler wrote, kept so its history carries on. */
export const DEFAULT_SAMPLES_FILE = join(homedir(), ".familiar", "sol-data", "derivatives-samples.jsonl");

/**
 * The samples file for a CoinGecko coin: SOL's is `solFile` itself, any other coin's sits beside it with the coin id
 * added ("derivatives-samples-jupiter-exchange-solana.jsonl").
 */
export function samplesFileFor(coinId: string, solFile: string = DEFAULT_SAMPLES_FILE): string {
  if (coinId === COIN_IDS.sol) return solFile;
  // The id becomes part of a path: CoinGecko ids are lowercase words and dashes, nothing else may get through.
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(coinId)) throw new RangeError(`${JSON.stringify(coinId)} is not a CoinGecko id`);
  const stem = solFile.endsWith(".jsonl") ? solFile.slice(0, -".jsonl".length) : solFile;
  return `${stem}-${coinId}.jsonl`;
}
