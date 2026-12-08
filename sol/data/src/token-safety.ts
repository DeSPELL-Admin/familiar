import { type CoinGeckoClient, CoinGeckoError } from "./client.ts";
import { getMintAccount, type MintAccount, type MintExtension, type MintRead } from "./mint.ts";
import { JITOSOL_MINT, JUP_MINT, USDC_MINT, WSOL_MINT } from "./pools.ts";
import { type RpcFetch, SOLANA_DEVNET_RPC, SOLANA_MAINNET_RPC, shortAddress } from "./solana-rpc.ts";
import type { Sourced } from "./sourced.ts";
import { type Flag, getTokenInfo, type TokenInfo } from "./token-info.ts";

/**
 * Token safety check (DES-969), run when a vault is made and before every council. A token blocks the vault when
 * someone can still mint more of it or freeze it, unless it is a known token whose issuer keeps that power on purpose
 * and the power is still in the issuer's hands (Circle on USDC, Jito's stake pool on JitoSOL).
 *
 * The chain is the authority: each mint account is read with one RPC call (read only), which gives the authority
 * addresses. CoinGecko's token info adds the GT score and honeypot flag, its own yes/no on the authorities (a second
 * opinion: if it disagrees with the chain, the token blocks until they agree) and the token's claimed symbol (a token
 * that calls itself USDC but is not USDC's mint blocks). Every reason is one plain sentence for the screen.
 */

export interface KnownAuthority {
  address: string;
  /** Who holds it, for the screen: "Circle". */
  who: string;
}

export interface KnownToken {
  mint: string;
  symbol: string;
  /** Null: no one may hold it. An address: only that holder is accepted. */
  mintAuthority: KnownAuthority | null;
  freezeAuthority: KnownAuthority | null;
  /** Why a kept authority is accepted, after "— expected". */
  why?: string;
}

/**
 * The mainnet tokens Familiar vaults hold, with the authorities each is expected to have. Read from the mint accounts
 * on 2026-12-08 (slot 478973643+). JitoSOL's mint authority is the stake pool's withdraw authority: the program address
 * of [Jito's stake pool Jito4APy…Awbb, "withdraw"] under the SPL stake pool program (bump 253), so only the pool can
 * mint it, against staked SOL. 965 kept a yes/no copy of this table until this one landed.
 */
export const KNOWN_TOKENS: Readonly<Record<string, KnownToken>> = {
  [WSOL_MINT]: { mint: WSOL_MINT, symbol: "SOL", mintAuthority: null, freezeAuthority: null },
  [USDC_MINT]: {
    mint: USDC_MINT,
    symbol: "USDC",
    mintAuthority: { address: "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG", who: "Circle" },
    freezeAuthority: { address: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", who: "Circle" },
    why: "Circle issues USDC",
  },
  [JUP_MINT]: { mint: JUP_MINT, symbol: "JUP", mintAuthority: null, freezeAuthority: null },
  [JITOSOL_MINT]: {
    mint: JITOSOL_MINT,
    symbol: "JitoSOL",
    mintAuthority: { address: "6iQKfEyhr3bZMotVkW6beNZz5CPAkiwvgV2CTje9pVSS", who: "Jito's stake pool" },
    freezeAuthority: null,
    why: "it mints JitoSOL only against staked SOL",
  },
};

/** Token-2022 extensions that only add labels or change how amounts are shown. Any other extension blocks. */
const HARMLESS_EXTENSIONS = new Set([
  "MintCloseAuthority",
  "InterestBearingConfig",
  "MetadataPointer",
  "TokenMetadata",
  "GroupPointer",
  "TokenGroup",
  "GroupMemberPointer",
  "TokenGroupMember",
  "ScaledUiAmount",
]);

const EXTENSION_RISK: Readonly<Record<string, string>> = {
  PermanentDelegate: "someone can move or burn tokens out of any holder's account",
  TransferHook: "a program runs on every transfer and can stop it",
  Pausable: "someone can pause every transfer",
  TransferFeeConfig: "every transfer pays a fee its owner can raise",
  DefaultAccountState: "new token accounts can start frozen",
  NonTransferable: "it cannot be transferred",
  ConfidentialTransferMint: "balances and transfers can be hidden",
  ConfidentialMintBurn: "supply can change out of sight",
  PermissionedBurn: "only a chosen authority can burn it",
};

/** GT scores below this are called out on the card. They do not block: the authorities decide. */
export const LOW_GT_SCORE = 30;

export type AuthorityStatus = "none" | "expected" | "revoked" | "changed" | "added" | "live";

export interface AuthorityCheck {
  kind: "mint" | "freeze";
  /** On chain now; null when there is none. */
  address: string | null;
  /** The known holder, for a known token. */
  expected: KnownAuthority | null;
  /**
   * none: no authority. expected: the known holder has it. revoked: a known holder's authority is gone (safer).
   * changed: someone other than the known holder has it. added: a known token that had none now has one.
   * live: an unknown token has one.
   */
  status: AuthorityStatus;
  ok: boolean;
  text: string;
}

export interface TokenSafety {
  mint: string;
  cluster: "mainnet" | "devnet";
  /** Our table's symbol for a known token; otherwise null (the token's own symbol is third-party text). */
  symbol: string | null;
  known: boolean;
  /** Nothing blocks. */
  ok: boolean;
  /** Plain sentences, one per reason the vault may not hold this token. Empty when ok. */
  blocks: string[];
  /** Plain sentences that do not block: expected authorities, the GT score. */
  notes: string[];
  program: MintAccount["program"] | null;
  mintAuthority: AuthorityCheck | null;
  freezeAuthority: AuthorityCheck | null;
  extensions: string[];
  coingecko: {
    status: "ok" | "not-listed" | "unavailable";
    gtScore: number | null;
    mintAuthority: Flag;
    freezeAuthority: Flag;
    isHoneypot: Flag;
    /** The token's own symbol, third-party text: display only. */
    untrustedSymbol: string | null;
  };
  /** Slot and time of the mint account read. */
  slot: number;
  readAt: string;
}

export interface SafetyInput {
  read: MintRead;
  cluster: "mainnet" | "devnet";
  /** CoinGecko's token info, or why there is none. */
  info: { status: "ok"; info: TokenInfo } | { status: "not-listed" | "unavailable" };
}

/** The verdict from a mint read and CoinGecko's token info. Pure: the I/O is in `getTokenSafety`. */
export function judgeToken(input: SafetyInput): TokenSafety {
  const { read, cluster } = input;
  const address = read.kind === "mint" ? read.mint.address : read.address;
  const known = cluster === "mainnet" ? KNOWN_TOKENS[address] : undefined;
  const name = known?.symbol ?? "this token";
  const blocks: string[] = [];
  const notes: string[] = [];
  const info = input.info.status === "ok" ? input.info.info : null;
  const coingecko: TokenSafety["coingecko"] = {
    status: input.info.status,
    gtScore: info?.gtScore ?? null,
    mintAuthority: info?.mintAuthority ?? "unknown",
    freezeAuthority: info?.freezeAuthority ?? "unknown",
    isHoneypot: info?.isHoneypot ?? "unknown",
    untrustedSymbol: info === null ? null : info.untrusted.symbol,
  };

  let mintCheck: AuthorityCheck | null = null;
  let freezeCheck: AuthorityCheck | null = null;
  let extensions: string[] = [];
  if (read.kind === "missing") {
    blocks.push(`There is no token at ${shortAddress(address)} on Solana ${cluster}.`);
  } else if (read.kind === "not-a-mint") {
    blocks.push(`${shortAddress(address)} is not a token mint.`);
  } else {
    const m = read.mint;
    mintCheck = authority("mint", m.mintAuthority, known, name);
    freezeCheck = authority("freeze", m.freezeAuthority, known, name);
    for (const c of [mintCheck, freezeCheck]) (c.ok ? notes : blocks).push(c.text);
    extensions = m.extensions.map((e) => e.name);
    for (const e of m.extensions) {
      const risk = extensionRisk(e);
      if (risk !== null) blocks.push(`${cap(name)} uses the Token-2022 ${e.name} feature: ${risk}.`);
    }
    // CoinGecko's yes/no is a second opinion. When it says the opposite of the chain, something is off.
    if (info !== null) {
      for (const [c, flag] of [
        [mintCheck, info.mintAuthority],
        [freezeCheck, info.freezeAuthority],
      ] as const) {
        const live = c.address !== null;
        if ((flag === "yes" && !live) || (flag === "no" && live)) {
          blocks.push(
            `CoinGecko says ${name} ${flag === "yes" ? "has" : "has no"} ${c.kind} authority, but the chain says ` +
              `${live ? `${shortAddress(c.address as string)} has it` : "no one has it"}: checking again before trusting either.`,
          );
        }
      }
    }
  }

  if (info?.isHoneypot === "yes") blocks.push(`CoinGecko flags ${name} as a honeypot: it may not be sellable.`);
  if (known === undefined && info !== null) {
    const claimed = info.untrusted.symbol.trim().toUpperCase();
    const twin = Object.values(KNOWN_TOKENS).find((k) => k.symbol.toUpperCase() === claimed);
    if (twin !== undefined) {
      blocks.push(
        `It calls itself ${twin.symbol}, but ${twin.symbol}'s mint is ${shortAddress(twin.mint)}: this is a different token.`,
      );
    }
  }
  if (cluster === "mainnet") {
    if (input.info.status === "not-listed") {
      (known ? notes : blocks).push(`CoinGecko has no record of ${name} on Solana.`);
    } else if (input.info.status === "unavailable") {
      // Without CoinGecko an unknown token's name and honeypot flag go unchecked; a known one is identified by its mint.
      (known ? notes : blocks).push(`CoinGecko's token info could not be read, so ${name} is not fully checked yet.`);
    }
  } else if (input.info.status !== "ok") {
    notes.push("Devnet test token: CoinGecko only lists mainnet tokens.");
  }
  if (coingecko.gtScore !== null) {
    const score = Math.round(coingecko.gtScore);
    notes.push(`GT score ${score} / 100${score < LOW_GT_SCORE ? " — low: few people trade or trust it" : ""}.`);
  }

  return {
    mint: address,
    cluster,
    symbol: known?.symbol ?? null,
    known: known !== undefined,
    ok: blocks.length === 0,
    blocks,
    notes,
    program: read.kind === "mint" ? read.mint.program : null,
    mintAuthority: mintCheck,
    freezeAuthority: freezeCheck,
    extensions,
    coingecko,
    slot: read.kind === "mint" ? read.mint.slot : read.slot,
    readAt: read.kind === "mint" ? read.mint.readAt : read.readAt,
  };
}

function authority(
  kind: "mint" | "freeze",
  address: string | null,
  known: KnownToken | undefined,
  name: string,
): AuthorityCheck {
  const expected = known === undefined ? null : kind === "mint" ? known.mintAuthority : known.freezeAuthority;
  // "mint more USDC", "mint more of this token", "freeze USDC".
  const verb = kind === "mint" ? (known === undefined ? "mint more of" : "mint more") : "freeze";
  const base = { kind, address, expected };
  if (address === null) {
    if (expected !== null) {
      return { ...base, status: "revoked", ok: true, text: `${expected.who} can no longer ${verb} ${name}.` };
    }
    return { ...base, status: "none", ok: true, text: `No one can ${verb} ${name}.` };
  }
  const who = shortAddress(address);
  if (known === undefined) {
    const harm =
      kind === "mint" ? "its supply can grow and dilute what the vault holds" : "it could lock the vault's tokens";
    return { ...base, status: "live", ok: false, text: `${who} can still ${verb} ${name}: ${harm}.` };
  }
  if (expected === null) {
    return {
      ...base,
      status: "added",
      ok: false,
      text: `${who} can now ${verb} ${name}, which had no ${kind} authority.`,
    };
  }
  if (expected.address !== address) {
    return {
      ...base,
      status: "changed",
      ok: false,
      text: `${cap(name)}'s ${kind} authority is now ${who}, not ${expected.who}'s ${shortAddress(expected.address)}.`,
    };
  }
  const why = known.why === undefined ? "" : ` (${known.why})`;
  return { ...base, status: "expected", ok: true, text: `${expected.who} can ${verb} ${name} — expected${why}.` };
}

function extensionRisk(e: MintExtension): string | null {
  if (HARMLESS_EXTENSIONS.has(e.name)) return null;
  // A transfer hook or pausable config with no program/authority set does nothing; an empty pubkey is all zeros.
  if ((e.name === "TransferHook" || e.name === "PermanentDelegate") && e.value.every((b) => b === 0)) return null;
  return EXTENSION_RISK[e.name] ?? "a Token-2022 feature this check does not cover yet";
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface TokenSafetyOptions {
  /** Which chain the mint lives on. Default mainnet. Devnet test tokens have no CoinGecko info. */
  cluster?: "mainnet" | "devnet";
  /** Override the RPC for the cluster. A paid RPC URL can hold a key: it is never logged. */
  rpcUrl?: string;
  rpcFetch?: RpcFetch;
}

/** One token: its mint account (RPC) and CoinGecko's token info (mainnet only), judged. */
export async function getTokenSafety(
  client: CoinGeckoClient,
  mint: string,
  options: TokenSafetyOptions = {},
): Promise<Sourced<TokenSafety>> {
  const cluster = options.cluster ?? "mainnet";
  const rpcUrl = options.rpcUrl ?? (cluster === "mainnet" ? SOLANA_MAINNET_RPC : SOLANA_DEVNET_RPC);
  const [read, info] = await Promise.all([
    getMintAccount(mint, {
      rpcUrl,
      now: client.now,
      ...(options.rpcFetch === undefined ? {} : { fetch: options.rpcFetch }),
    }),
    cluster === "mainnet" ? tokenInfo(client, mint) : Promise.resolve(null),
  ]);
  const verdict = judgeToken({
    read,
    cluster,
    info: info === null ? { status: "not-listed" } : info.status === "ok" ? info : { status: info.status },
  });
  const fetched = info !== null && info.status === "ok" ? info.sourced : { fetchedAt: verdict.readAt, cached: false };
  return { ...client.sourced("coingecko.token_info", fetched, verdict), tool: "token_safety" };
}

type InfoResult =
  | { status: "ok"; info: TokenInfo; sourced: Sourced<TokenInfo> }
  | { status: "not-listed" | "unavailable" };

async function tokenInfo(client: CoinGeckoClient, mint: string): Promise<InfoResult> {
  try {
    const sourced = await getTokenInfo(client, mint);
    return { status: "ok", info: sourced.data, sourced };
  } catch (err) {
    if (err instanceof CoinGeckoError && err.status === 404) return { status: "not-listed" };
    return { status: "unavailable" };
  }
}

export interface VaultToken {
  /** The mint the vault holds (on devnet, our test token). */
  mint: string;
  /** For a devnet test token, the mainnet token it stands for: checked too, with CoinGecko's info. */
  standsFor?: string;
}

export interface VaultSafety {
  ok: boolean;
  /** Every block, prefixed with the token it is about. */
  blocks: string[];
  tokens: TokenSafety[];
}

export interface VaultSafetyOptions {
  /** Where the vault's own mints live. Default devnet. */
  cluster?: "mainnet" | "devnet";
  rpcUrl?: string;
  mainnetRpcUrl?: string;
  rpcFetch?: RpcFetch;
}

/**
 * Every token a vault holds, before the vault is made and before each council. A devnet test token is checked on
 * devnet (its own authorities) and so is the mainnet token it stands for (authorities, known table, CoinGecko).
 */
export async function checkVaultTokens(
  client: CoinGeckoClient,
  tokens: readonly VaultToken[],
  options: VaultSafetyOptions = {},
): Promise<Sourced<VaultSafety>> {
  const cluster = options.cluster ?? "devnet";
  const fetch = options.rpcFetch === undefined ? {} : { rpcFetch: options.rpcFetch };
  const checks: Sourced<TokenSafety>[] = [];
  for (const t of tokens) {
    const rpcUrl = options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl };
    checks.push(await getTokenSafety(client, t.mint, { cluster, ...rpcUrl, ...fetch }));
    // A mainnet mint was just checked with CoinGecko's info; a stand-in is checked as the mainnet token too.
    if (t.standsFor !== undefined && !(cluster === "mainnet" && t.standsFor === t.mint)) {
      const mainnetRpc = options.mainnetRpcUrl === undefined ? {} : { rpcUrl: options.mainnetRpcUrl };
      checks.push(await getTokenSafety(client, t.standsFor, { cluster: "mainnet", ...mainnetRpc, ...fetch }));
    }
  }
  const tokensOut = checks.map((c) => c.data);
  const blocks = tokensOut.flatMap((t) =>
    t.blocks.map((b) => `${t.symbol ?? shortAddress(t.mint)}${t.cluster === "devnet" ? " (devnet)" : ""}: ${b}`),
  );
  const oldest = checks.reduce<Sourced<TokenSafety> | null>(
    (a, b) => (a === null || Date.parse(b.fetchedAt) < Date.parse(a.fetchedAt) ? b : a),
    null,
  );
  const data: VaultSafety = { ok: blocks.length === 0, blocks, tokens: tokensOut };
  return {
    ...client.sourced(
      "coingecko.token_info",
      { fetchedAt: oldest?.fetchedAt ?? new Date(client.now()).toISOString(), cached: checks.every((c) => c.cached) },
      data,
    ),
    tool: "token_safety",
  };
}
