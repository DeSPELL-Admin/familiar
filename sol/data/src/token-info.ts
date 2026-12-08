import type { CoinGeckoClient } from "./client.ts";
import { numOrNull, obj, segment, solanaAddress, str, strOrNull } from "./parse.ts";
import { SOLANA_NETWORK } from "./pools.ts";
import type { Sourced } from "./sourced.ts";

/**
 * Token safety facts (coingecko.token_info): GET /networks/{network}/tokens/{address}/info. The vault's safety check
 * (DES-969) reads mint and freeze authority, honeypot flag and GT score from here, before a vault is made and before
 * every meeting. Name and symbol are third-party text: they are kept apart under `untrusted` and must never reach a
 * model prompt as instructions. The description and socials are not read at all.
 */

/** "yes" / "no" as CoinGecko reports it; "unknown" when it does not say. */
export type Flag = "yes" | "no" | "unknown";

export interface TokenInfo {
  network: string;
  address: string;
  decimals: number | null;
  coingeckoCoinId: string | null;
  /** GeckoTerminal trust score, 0-100. */
  gtScore: number | null;
  gtScoreDetails: Record<string, number>;
  gtVerified: boolean;
  /** Someone can still mint more of this token. */
  mintAuthority: Flag;
  /** Someone can still freeze holders' token accounts. */
  freezeAuthority: Flag;
  isHoneypot: Flag;
  holdersCount: number | null;
  /** Share of supply held by the 10 largest holders, in percent. */
  top10HolderPct: number | null;
  /** Third-party text for display only. */
  untrusted: { name: string; symbol: string };
}

export interface TokenInfoOptions {
  network?: string;
}

/** Ten minutes: an authority can be revoked or set at any time, and the check runs before every meeting. */
const TOKEN_INFO_TTL_MS = 600_000;

export async function getTokenInfo(
  client: CoinGeckoClient,
  address: string,
  options: TokenInfoOptions = {},
): Promise<Sourced<TokenInfo>> {
  const network = options.network ?? SOLANA_NETWORK;
  const path = `/networks/${segment(network)}/tokens/${solanaAddress(address, "token")}/info`;
  const fetched = await client.get("onchain", path, {}, TOKEN_INFO_TTL_MS);
  return client.sourced("coingecko.token_info", fetched, readTokenInfo(fetched.body, network));
}

export function readTokenInfo(body: unknown, network: string): TokenInfo {
  const root = obj(body, "token_info");
  const data = obj(root.data, "token_info.data");
  const a = obj(data.attributes, "token_info.attributes");
  const details: Record<string, number> = {};
  if (typeof a.gt_score_details === "object" && a.gt_score_details !== null) {
    for (const [k, v] of Object.entries(a.gt_score_details)) {
      const n = numOrNull(v);
      if (n !== null) details[k] = n;
    }
  }
  const holders = typeof a.holders === "object" && a.holders !== null ? (a.holders as Record<string, unknown>) : {};
  const distribution =
    typeof holders.distribution_percentage === "object" && holders.distribution_percentage !== null
      ? (holders.distribution_percentage as Record<string, unknown>)
      : {};
  return {
    network,
    address: str(a.address, "token_info.address"),
    decimals: numOrNull(a.decimals),
    coingeckoCoinId: strOrNull(a.coingecko_coin_id),
    gtScore: numOrNull(a.gt_score),
    gtScoreDetails: details,
    gtVerified: a.gt_verified === true,
    mintAuthority: flag(a.mint_authority),
    freezeAuthority: flag(a.freeze_authority),
    isHoneypot: flag(a.is_honeypot),
    holdersCount: numOrNull(holders.count),
    top10HolderPct: numOrNull(distribution.top_10),
    untrusted: { name: strOrNull(a.name) ?? "", symbol: strOrNull(a.symbol) ?? "" },
  };
}

/** CoinGecko sends "yes"/"no" (or booleans for is_honeypot); anything else is unknown. */
function flag(value: unknown): Flag {
  if (value === true) return "yes";
  if (value === false) return "no";
  if (typeof value !== "string") return "unknown";
  const v = value.trim().toLowerCase();
  if (v === "yes" || v === "true") return "yes";
  if (v === "no" || v === "false") return "no";
  return "unknown";
}
