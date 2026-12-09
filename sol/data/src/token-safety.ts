import { type CoinGeckoClient, CoinGeckoError } from "./client.ts";
import { getMintAccount, type MintAccount, type MintExtension, type MintRead } from "./mint.ts";
import { solanaAddress } from "./parse.ts";
import {
  DEVNET_TEST_JITOSOL_MINT,
  DEVNET_TEST_JUP_MINT,
  DEVNET_TEST_USDC_MINT,
  JITOSOL_MINT,
  JUP_MINT,
  USDC_MINT,
  WSOL_MINT,
} from "./pools.ts";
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

export const DEVNET_TEST_TOKEN = "devnet test token" as const;

export interface KnownToken {
  mint: string;
  symbol: string;
  /** How the sentences name it, when not the symbol: "devnet test USDC". */
  name?: string;
  /** Our own devnet stand-ins carry this tag, so the screen never mixes them up with the mainnet issuer's tokens. */
  tag?: typeof DEVNET_TEST_TOKEN;
  /** For a devnet test token, the mainnet token it stands for (checked too). */
  standsFor?: string;
  /** Null: no one may hold it. An address: only that holder is accepted. */
  mintAuthority: KnownAuthority | null;
  freezeAuthority: KnownAuthority | null;
  /** Why a kept authority is accepted, after "— expected". */
  why?: string;
  /** Other names a look-alike might use: "USD Coin". */
  aliases?: readonly string[];
}

/**
 * The mainnet tokens Familiar vaults hold, with the authorities each is expected to have. Read from the mint accounts
 * on 2026-12-08 (slot 478973643+). JitoSOL's mint authority is the stake pool's withdraw authority: the program address
 * of [Jito's stake pool Jito4APy…Awbb, "withdraw"] under the SPL stake pool program (bump 253), so only the pool can
 * mint it, against staked SOL. 965 kept a yes/no copy of this table until this one landed.
 */
export const KNOWN_TOKENS: Readonly<Record<string, KnownToken>> = {
  [WSOL_MINT]: {
    mint: WSOL_MINT,
    symbol: "SOL",
    mintAuthority: null,
    freezeAuthority: null,
    aliases: ["WSOL", "Wrapped SOL", "Solana"],
  },
  [USDC_MINT]: {
    mint: USDC_MINT,
    symbol: "USDC",
    aliases: ["USD Coin"],
    mintAuthority: { address: "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG", who: "Circle" },
    freezeAuthority: { address: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", who: "Circle" },
    why: "Circle issues USDC",
  },
  [JUP_MINT]: { mint: JUP_MINT, symbol: "JUP", mintAuthority: null, freezeAuthority: null, aliases: ["Jupiter"] },
  [JITOSOL_MINT]: {
    mint: JITOSOL_MINT,
    symbol: "JitoSOL",
    aliases: ["Jito Staked SOL"],
    mintAuthority: { address: "6iQKfEyhr3bZMotVkW6beNZz5CPAkiwvgV2CTje9pVSS", who: "Jito's stake pool" },
    freezeAuthority: null,
    why: "it mints JitoSOL only against staked SOL",
  },
};

/**
 * The devnet tokens Familiar vaults hold. Native SOL is the same mint on every cluster. Our test USDC and test JUP
 * (DES-991, read 2026-12-09) have no authorities (removed at setup). Our test JitoSOL's mint authority is our devnet stake pool's withdraw authority,
 * the program address of [32eBnkov…hiW7, "withdraw"] under the SPL stake pool program (bump 255); its manager is our
 * devnet key 7CDa…Hsz9. Read from the mint accounts on 2026-12-08.
 */
export const DEVNET_TOKENS: Readonly<Record<string, KnownToken>> = {
  [WSOL_MINT]: { mint: WSOL_MINT, symbol: "SOL", mintAuthority: null, freezeAuthority: null },
  [DEVNET_TEST_USDC_MINT]: {
    mint: DEVNET_TEST_USDC_MINT,
    symbol: "USDC",
    name: "devnet test USDC",
    tag: DEVNET_TEST_TOKEN,
    standsFor: USDC_MINT,
    mintAuthority: null,
    freezeAuthority: null,
  },
  [DEVNET_TEST_JUP_MINT]: {
    mint: DEVNET_TEST_JUP_MINT,
    symbol: "JUP",
    name: "devnet test JUP",
    tag: DEVNET_TEST_TOKEN,
    standsFor: JUP_MINT,
    mintAuthority: null,
    freezeAuthority: null,
  },
  [DEVNET_TEST_JITOSOL_MINT]: {
    mint: DEVNET_TEST_JITOSOL_MINT,
    symbol: "JitoSOL",
    name: "devnet test JitoSOL",
    tag: DEVNET_TEST_TOKEN,
    standsFor: JITOSOL_MINT,
    mintAuthority: { address: "8ML6XcYtGcYk14osY76eLvRCKHZT4qBex8Tdp4Ayb1ry", who: "Our devnet test stake pool" },
    freezeAuthority: null,
    why: "it mints test JitoSOL only against staked devnet SOL",
  },
};

/** Token-2022 extensions that only add labels or change how amounts are shown. Any other extension blocks. */
const HARMLESS_EXTENSIONS = new Set([
  "MintCloseAuthority",
  "MetadataPointer",
  "TokenMetadata",
  "GroupPointer",
  "TokenGroup",
  "GroupMemberPointer",
  "TokenGroupMember",
]);

/**
 * Extensions whose value starts with an authority (32 bytes, all zeros for none). With no authority they are fixed
 * and harmless; with one, someone can change them later.
 */
const AUTHORITY_FIRST = new Set([
  "InterestBearingConfig",
  "ScaledUiAmount",
  "Pausable",
  "PermanentDelegate",
  "TransferHook",
]);

const EXTENSION_RISK: Readonly<Record<string, string>> = {
  PermanentDelegate: "someone can move or burn tokens out of any holder's account",
  TransferHook: "a program runs on every transfer and can stop it",
  Pausable: "someone can pause every transfer",
  InterestBearingConfig: "someone can change the interest rate that sets how its amounts are shown",
  ScaledUiAmount: "someone can change the multiplier that sets how its amounts are shown",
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
  /** "devnet test token" for our own devnet stand-ins; null otherwise. */
  tag: typeof DEVNET_TEST_TOKEN | null;
  /** For a devnet test token, the mainnet token it stands for. */
  standsFor: string | null;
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
  /** Slot and time of the mint account read; slot null when it could not be read. */
  slot: number | null;
  readAt: string;
}

/** The mint account could not be read (the RPC failed after retries, or the account did not parse). */
export interface UnreadableMint {
  kind: "unreadable";
  address: string;
  readAt: string;
}

export interface SafetyInput {
  read: MintRead | UnreadableMint;
  cluster: "mainnet" | "devnet";
  /** CoinGecko's token info, or why there is none. */
  info: { status: "ok"; info: TokenInfo } | { status: "not-listed" | "unavailable" };
}

/** The verdict from a mint read and CoinGecko's token info. Pure: the I/O is in `getTokenSafety`. */
export function judgeToken(input: SafetyInput): TokenSafety {
  const { read, cluster } = input;
  const address = read.kind === "mint" ? read.mint.address : read.address;
  const known = (cluster === "mainnet" ? KNOWN_TOKENS : DEVNET_TOKENS)[address];
  const name = known?.name ?? known?.symbol ?? "this token";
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
  } else if (read.kind === "unreadable") {
    blocks.push(
      `Could not read ${name}'s mint account on Solana ${cluster} just now: checking again before trusting it.`,
    );
  } else {
    const m = read.mint;
    mintCheck = authority("mint", m.mintAuthority, known, name);
    freezeCheck = authority("freeze", m.freezeAuthority, known, name);
    for (const c of [mintCheck, freezeCheck]) (c.ok ? notes : blocks).push(c.text);
    // Devnet tokens have no CoinGecko record and no mainnet name to check, so only our own test tokens pass there.
    if (cluster === "devnet" && known === undefined) {
      blocks.push("Not one of our devnet test tokens: only those can be checked on devnet.");
    }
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
    const twin = lookAlikeOf(info.untrusted.symbol, info.untrusted.name);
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
    notes.push(
      known?.tag === DEVNET_TEST_TOKEN
        ? `Devnet test token: no CoinGecko record; the mainnet ${known.symbol} it stands for is checked instead.`
        : "On devnet: CoinGecko only lists mainnet tokens.",
    );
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
    tag: known?.tag ?? null,
    standsFor: known?.standsFor ?? null,
    ok: blocks.length === 0,
    blocks,
    notes,
    program: read.kind === "mint" ? read.mint.program : null,
    mintAuthority: mintCheck,
    freezeAuthority: freezeCheck,
    extensions,
    coingecko,
    slot: read.kind === "mint" ? read.mint.slot : read.kind === "unreadable" ? null : read.slot,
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
    // The address stays in `address`; the sentence says only why it blocks.
    const text =
      kind === "mint"
        ? "Not on our token list, and someone can still mint more of it: its supply can grow."
        : "Not on our token list, and someone can still freeze it: it could lock the vault's tokens.";
    return { ...base, status: "live", ok: false, text };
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
  // No authority (and, for a transfer hook, no program): an empty pubkey is all zeros. A transfer hook's value is its
  // authority then its program, so both must be empty; Pausable's paused flag is zero too (not stuck paused).
  if (AUTHORITY_FIRST.has(e.name)) {
    const fixed = e.name === "InterestBearingConfig" || e.name === "ScaledUiAmount" ? e.value.subarray(0, 32) : e.value;
    if (fixed.every((b) => b === 0)) return null;
  }
  return EXTENSION_RISK[e.name] ?? "a Token-2022 feature this check does not cover yet";
}

/**
 * The known token an unknown one passes itself off as, by its symbol or name: compared after folding Unicode
 * look-alikes (Cyrillic "Ѕ", full-width letters, zero-width spaces) and punctuation away. A symbol that contains a
 * known symbol of four letters or more ("USDC.e", "xUSDC") counts too; shorter ones (SOL, JUP) must match whole, so
 * mSOL and the like pass.
 */
export function lookAlikeOf(symbol: string, name: string): KnownToken | undefined {
  const sym = skeleton(symbol);
  const nm = skeleton(name);
  if (sym === "" && nm === "") return undefined;
  return Object.values(KNOWN_TOKENS).find((k) => {
    const own = skeleton(k.symbol);
    if (sym === own || (own.length >= 4 && sym.includes(own))) return true;
    return [k.symbol, ...(k.aliases ?? [])].some((a) => {
      const s = skeleton(a);
      return s === sym || s === nm;
    });
  });
}

/** Letters that look like Latin capitals, after NFKC (which already folds full-width forms). */
const CONFUSABLE: Readonly<Record<string, string>> = {
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  Ѕ: "S",
  І: "I",
  Ј: "J",
  У: "Y",
  Ԁ: "D",
  Ꮪ: "S",
  Ꭰ: "D",
  Ꮯ: "C",
  Ꮜ: "U",
  Α: "A",
  Β: "B",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Υ: "Y",
  Χ: "X",
  "0": "O",
  "1": "I",
  "5": "S",
  $: "S",
};

/** "UЅDC\u200b" and "u.s.d.c" both become "USDC". */
function skeleton(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFKC").toUpperCase()) {
    const c = CONFUSABLE[ch] ?? ch;
    if (/^[A-Z0-9]$/.test(c)) out += c;
  }
  return out;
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
  /** Wait before retrying a failed RPC read. Default 1,000 ms. */
  retryDelayMs?: number;
}

/** One token: its mint account (RPC) and CoinGecko's token info (mainnet only), judged. */
export async function getTokenSafety(
  client: CoinGeckoClient,
  mint: string,
  options: TokenSafetyOptions = {},
): Promise<Sourced<TokenSafety>> {
  const cluster = options.cluster ?? "mainnet";
  const rpcUrl = options.rpcUrl ?? (cluster === "mainnet" ? SOLANA_MAINNET_RPC : SOLANA_DEVNET_RPC);
  // A malformed address is the caller's mistake and throws; a failed read becomes a block the screen can show.
  solanaAddress(mint, "mint");
  const [read, info] = await Promise.all([
    getMintAccount(mint, {
      rpcUrl,
      now: client.now,
      ...(options.rpcFetch === undefined ? {} : { fetch: options.rpcFetch }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    }).catch(
      (): UnreadableMint => ({ kind: "unreadable", address: mint, readAt: new Date(client.now()).toISOString() }),
    ),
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

/** "USDC", "USDC (devnet test token)", "Es9v…wNYB". */
function label(t: TokenSafety): string {
  if (t.symbol === null) return `${shortAddress(t.mint)}${t.cluster === "devnet" ? " (devnet)" : ""}`;
  return t.tag === null ? t.symbol : `${t.symbol} (${t.tag})`;
}

export interface VaultToken {
  /** The mint the vault holds (on devnet, our test token). */
  mint: string;
  /**
   * For a devnet test token, the mainnet token it stands for: checked too, with CoinGecko's info. Defaults to the
   * devnet table's `standsFor` (native SOL stands for itself).
   */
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
  retryDelayMs?: number;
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
  const fetch = {
    ...(options.rpcFetch === undefined ? {} : { rpcFetch: options.rpcFetch }),
    ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
  };
  const checks: Sourced<TokenSafety>[] = [];
  for (const t of tokens) {
    const rpcUrl = options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl };
    checks.push(await getTokenSafety(client, t.mint, { cluster, ...rpcUrl, ...fetch }));
    // Our devnet test tokens name the mainnet token they stand for; native SOL stands for itself.
    const standsFor =
      t.standsFor ??
      (cluster === "devnet" ? (DEVNET_TOKENS[t.mint]?.standsFor ?? DEVNET_TOKENS[t.mint]?.mint) : undefined);
    // A mainnet mint was just checked with CoinGecko's info; a stand-in is checked as the mainnet token too.
    if (standsFor !== undefined && !(cluster === "mainnet" && standsFor === t.mint)) {
      const mainnetRpc = options.mainnetRpcUrl === undefined ? {} : { rpcUrl: options.mainnetRpcUrl };
      checks.push(await getTokenSafety(client, standsFor, { cluster: "mainnet", ...mainnetRpc, ...fetch }));
    }
  }
  const tokensOut = checks.map((c) => c.data);
  const blocks = tokensOut.flatMap((t) => t.blocks.map((b) => `${label(t)}: ${b}`));
  const oldest = checks.reduce<Sourced<TokenSafety> | null>(
    (a, b) => (a === null || Date.parse(b.fetchedAt) < Date.parse(a.fetchedAt) ? b : a),
    null,
  );
  // An empty list means the vault's tokens could not be loaded, not that they are safe.
  if (tokens.length === 0) blocks.push("No tokens to check: the vault's token list is empty.");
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
