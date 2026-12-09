import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SAFETY_EXAMPLES } from "../scripts/safety-examples.ts";
import { type MintRead, readMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./mint.ts";
import {
  DEVNET_TEST_JITOSOL_MINT,
  DEVNET_TEST_JUP_MINT,
  JITOSOL_MINT,
  JUP_MINT,
  USDC_MINT,
  WSOL_MINT,
} from "./pools.ts";
import { base58, type RpcFetch, SOLANA_DEVNET_RPC, SOLANA_MAINNET_RPC } from "./solana-rpc.ts";
import { recording, routeFor, testClient } from "./test-helpers.ts";
import type { TokenInfo } from "./token-info.ts";
import {
  checkVaultTokens,
  getTokenSafety,
  judgeToken,
  KNOWN_TOKENS,
  lookAlikeOf,
  type SafetyInput,
} from "./token-safety.ts";

const NOW = "2026-12-08T11:30:00.000Z";
const mintFiles: Record<string, string> = {
  [WSOL_MINT]: "mint-sol.json",
  [USDC_MINT]: "mint-usdc.json",
  [JUP_MINT]: "mint-jup.json",
  [JITOSOL_MINT]: "mint-jitosol.json",
  [SAFETY_EXAMPLES.usdt]: "mint-usdt.json",
  [SAFETY_EXAMPLES.usdcLookalike]: "mint-usdc-lookalike.json",
};
const infoFiles = [
  "token-info-sol.json",
  "token-info-usdc.json",
  "token-info-jup.json",
  "token-info-jitosol.json",
  "token-info-usdt.json",
  "token-info-usdc-lookalike.json",
];

/** Answers getAccountInfo from the recorded mint accounts: mainnet by address; devnet has our test USDC and wSOL. */
function rpc(overrides: Record<string, unknown> = {}): { fetch: RpcFetch; urls: string[] } {
  const urls: string[] = [];
  const fetch: RpcFetch = async (url, init) => {
    urls.push(url);
    const address = (JSON.parse(init.body) as { params: [string] }).params[0];
    let body = overrides[`${url} ${address}`];
    if (body === undefined && url === SOLANA_DEVNET_RPC) {
      // The native mint is the same account on every cluster.
      const file =
        address === SAFETY_EXAMPLES.devnetUsdc
          ? "mint-devnet-usdc.json"
          : address === DEVNET_TEST_JITOSOL_MINT
            ? "mint-devnet-jitosol.json"
            : address === DEVNET_TEST_JUP_MINT
              ? "mint-devnet-jup.json"
              : mintFiles[address];
      body = file === undefined ? noAccount() : recording(file).body;
    }
    if (body === undefined) {
      const file = mintFiles[address];
      body = file === undefined ? noAccount() : recording(file).body;
    }
    return { status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetch, urls };
}

function noAccount() {
  return { jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: null } };
}

function client() {
  return testClient(
    infoFiles.map((f) => routeFor(recording(f))),
    NOW,
  );
}

/** An RPC body for a mint built from parts (82-byte SPL mint, or Token-2022 with extensions). */
function mintBody(o: {
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  program?: string;
  extensions?: Array<[number, Buffer]>;
  length?: number;
}): unknown {
  const base = Buffer.alloc(82);
  const key = (offset: number, k: string | null | undefined) => {
    if (k === null || k === undefined) return;
    base.writeUInt32LE(1, offset);
    decode58(k).copy(base, offset + 4);
  };
  key(0, o.mintAuthority);
  base.writeBigUInt64LE(1_000_000n, 36);
  base.writeUInt8(6, 44);
  base.writeUInt8(1, 45);
  key(46, o.freezeAuthority);
  let data: Buffer = base;
  if (o.extensions !== undefined) {
    const parts: Buffer[] = [base, Buffer.alloc(165 - 82), Buffer.from([1])];
    for (const [type, value] of o.extensions) {
      const head = Buffer.alloc(4);
      head.writeUInt16LE(type, 0);
      head.writeUInt16LE(value.length, 2);
      parts.push(head, value);
    }
    data = Buffer.concat(parts);
  }
  if (o.length !== undefined) data = Buffer.concat([data, Buffer.alloc(o.length - data.length)]);
  return {
    jsonrpc: "2.0",
    id: 1,
    result: {
      context: { slot: 42 },
      value: { owner: o.program ?? TOKEN_PROGRAM_ID, data: [data.toString("base64"), "base64"], lamports: 1 },
    },
  };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function decode58(s: string): Buffer {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n.toString(16).padStart(64, "0");
  return Buffer.from(hex, "hex");
}

const STRANGER = "4hQxYQ3yM8v1gS9tDwXo3p6s1x2K5u8nJb7r9cZfm2Rp";

function info(partial: Partial<TokenInfo> & { symbol?: string; name?: string }): SafetyInput["info"] {
  return {
    status: "ok",
    info: {
      network: "solana",
      address: "x",
      decimals: 6,
      coingeckoCoinId: null,
      gtScore: partial.gtScore ?? 50,
      gtScoreDetails: {},
      gtVerified: false,
      mintAuthority: partial.mintAuthority ?? "unknown",
      freezeAuthority: partial.freezeAuthority ?? "unknown",
      isHoneypot: partial.isHoneypot ?? "unknown",
      holdersCount: null,
      top10HolderPct: null,
      untrusted: { name: partial.name ?? "", symbol: partial.symbol ?? "" },
    },
  };
}

function read(address: string, body: unknown): MintRead {
  return readMint(body, address, NOW);
}

describe("mint account (Solana RPC, recorded)", () => {
  it("reads USDC's authorities as addresses", () => {
    const r = read(USDC_MINT, recording("mint-usdc.json").body);
    assert.equal(r.kind, "mint");
    assert.ok(r.kind === "mint");
    assert.equal(r.mint.program, "spl-token");
    assert.equal(r.mint.decimals, 6);
    assert.equal(r.mint.mintAuthority, "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG");
    assert.equal(r.mint.freezeAuthority, "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar");
    assert.deepEqual(r.mint.extensions, []);
  });

  it("our devnet test USDC has neither authority", () => {
    const r = read(SAFETY_EXAMPLES.devnetUsdc, recording("mint-devnet-usdc.json").body);
    assert.ok(r.kind === "mint");
    assert.equal(r.mint.mintAuthority, null);
    assert.equal(r.mint.freezeAuthority, null);
  });

  it("the known table matches the recorded mainnet mints", () => {
    for (const k of Object.values(KNOWN_TOKENS)) {
      const r = read(k.mint, recording(mintFiles[k.mint] as string).body);
      assert.ok(r.kind === "mint");
      assert.equal(r.mint.mintAuthority, k.mintAuthority?.address ?? null, k.symbol);
      assert.equal(r.mint.freezeAuthority, k.freezeAuthority?.address ?? null, k.symbol);
    }
  });

  it("tells a missing account and a non-mint account apart from a mint", () => {
    assert.equal(read("x", noAccount()).kind, "missing");
    // A 165-byte token account owned by the token program is not a mint.
    assert.equal(read("x", mintBody({ length: 165 })).kind, "not-a-mint");
    assert.equal(read("x", mintBody({ program: "11111111111111111111111111111111" })).kind, "not-a-mint");
  });

  it("reads Token-2022 extensions after the account type byte", () => {
    const r = read(
      "x",
      mintBody({
        program: TOKEN_2022_PROGRAM_ID,
        extensions: [
          [18, Buffer.alloc(64)],
          [12, Buffer.alloc(32, 7)],
        ],
      }),
    );
    assert.ok(r.kind === "mint");
    assert.equal(r.mint.program, "token-2022");
    assert.deepEqual(
      r.mint.extensions.map((e) => e.name),
      ["MetadataPointer", "PermanentDelegate"],
    );
  });
});

describe("token safety: the vault's tokens pass", () => {
  it("SOL/USDC on mainnet: USDC's kept authorities are Circle's, as expected", async () => {
    const { client: c } = client();
    const r = rpc();
    const usdc = await getTokenSafety(c, USDC_MINT, { rpcFetch: r.fetch });
    assert.equal(usdc.tool, "token_safety");
    assert.equal(usdc.source, "mainnet-data");
    assert.equal(usdc.data.ok, true);
    assert.deepEqual(usdc.data.blocks, []);
    assert.equal(usdc.data.mintAuthority?.status, "expected");
    assert.equal(usdc.data.freezeAuthority?.text, "Circle can freeze USDC — expected (Circle issues USDC).");
    assert.ok(usdc.data.notes.includes("GT score 79 / 100."));
    const sol = await getTokenSafety(c, WSOL_MINT, { rpcFetch: r.fetch });
    assert.equal(sol.data.ok, true);
    assert.deepEqual(sol.data.notes.slice(0, 2), ["No one can mint more SOL.", "No one can freeze SOL."]);
    assert.deepEqual(r.urls, [SOLANA_MAINNET_RPC, SOLANA_MAINNET_RPC]);
  });

  it("JUP/USDC: JUP has no authorities", async () => {
    const { client: c } = client();
    const jup = await getTokenSafety(c, JUP_MINT, { rpcFetch: rpc().fetch });
    assert.equal(jup.data.ok, true);
    assert.equal(jup.data.symbol, "JUP");
  });

  it("JitoSOL: the stake pool's mint authority is expected", async () => {
    const { client: c } = client();
    const jito = await getTokenSafety(c, JITOSOL_MINT, { rpcFetch: rpc().fetch });
    assert.equal(jito.data.ok, true);
    assert.equal(
      jito.data.mintAuthority?.text,
      "Jito's stake pool can mint more JitoSOL — expected (it mints JitoSOL only against staked SOL).",
    );
  });

  it("the devnet JUP/USDC vault (DES-991): our test JUP stands for mainnet JUP, both without authorities", async () => {
    const { client: c } = client();
    const r = rpc();
    const v = await checkVaultTokens(
      c,
      [
        { mint: DEVNET_TEST_JUP_MINT, standsFor: JUP_MINT },
        { mint: SAFETY_EXAMPLES.devnetUsdc, standsFor: USDC_MINT },
      ],
      { rpcFetch: r.fetch },
    );
    assert.equal(v.data.ok, true);
    assert.deepEqual(
      v.data.tokens.map((t) => [t.cluster, t.symbol, t.tag, t.blocks.length]),
      [
        ["devnet", "JUP", "devnet test token", 0],
        ["mainnet", "JUP", null, 0],
        ["devnet", "USDC", "devnet test token", 0],
        ["mainnet", "USDC", null, 0],
      ],
    );
    const devJup = read(DEVNET_TEST_JUP_MINT, recording("mint-devnet-jup.json").body);
    assert.ok(devJup.kind === "mint");
    assert.equal(devJup.mint.decimals, 6);
    assert.equal(devJup.mint.mintAuthority, null);
    assert.equal(devJup.mint.freezeAuthority, null);
  });

  it("the devnet vault: test USDC on devnet and the mainnet USDC it stands for", async () => {
    const { client: c } = client();
    const r = rpc();
    const v = await checkVaultTokens(
      c,
      [
        { mint: WSOL_MINT, standsFor: WSOL_MINT },
        { mint: SAFETY_EXAMPLES.devnetUsdc, standsFor: USDC_MINT },
      ],
      { rpcFetch: r.fetch },
    );
    assert.equal(v.tool, "token_safety");
    assert.equal(v.data.ok, true);
    assert.deepEqual(
      v.data.tokens.map((t) => [t.cluster, t.symbol, t.tag]),
      [
        ["devnet", "SOL", null],
        ["mainnet", "SOL", null],
        ["devnet", "USDC", "devnet test token"],
        ["mainnet", "USDC", null],
      ],
    );
    assert.deepEqual(r.urls, [SOLANA_DEVNET_RPC, SOLANA_MAINNET_RPC, SOLANA_DEVNET_RPC, SOLANA_MAINNET_RPC]);
    // The devnet test USDC's sentences name it as ours, never as Circle's.
    const devUsdc = v.data.tokens[2];
    assert.equal(devUsdc?.standsFor, USDC_MINT);
    assert.deepEqual(devUsdc?.notes, [
      "No one can mint more devnet test USDC.",
      "No one can freeze devnet test USDC.",
      "Devnet test token: no CoinGecko record; the mainnet USDC it stands for is checked instead.",
    ]);
    assert.ok(!devUsdc?.notes.some((n) => n.includes("Circle")));
  });

  it("devnet test JitoSOL: our stake pool's mint authority is expected, and mainnet JitoSOL is checked from the table", async () => {
    const { client: c } = client();
    const v = await checkVaultTokens(c, [{ mint: DEVNET_TEST_JITOSOL_MINT }], { rpcFetch: rpc().fetch });
    assert.equal(v.data.ok, true);
    const [dev, main] = v.data.tokens;
    assert.equal(dev?.tag, "devnet test token");
    assert.equal(
      dev?.mintAuthority?.text,
      "Our devnet test stake pool can mint more devnet test JitoSOL — expected (it mints test JitoSOL only against staked devnet SOL).",
    );
    assert.equal(main?.cluster, "mainnet");
    assert.equal(main?.symbol, "JitoSOL");
    assert.match(main?.mintAuthority?.text ?? "", /^Jito's stake pool can mint more JitoSOL — expected/);
  });
});

describe("token safety: what blocks", () => {
  it("USDT: not on our list, and Tether can mint and freeze it", async () => {
    const { client: c } = client();
    const usdt = await getTokenSafety(c, SAFETY_EXAMPLES.usdt, { rpcFetch: rpc().fetch });
    assert.equal(usdt.data.ok, false);
    assert.equal(usdt.data.known, false);
    assert.deepEqual(usdt.data.blocks, [
      "Not on our token list, and someone can still mint more of it: its supply can grow.",
      "Not on our token list, and someone can still freeze it: it could lock the vault's tokens.",
    ]);
    // Who holds them stays in the data, off the sentence.
    assert.equal(usdt.data.freezeAuthority?.address, "Q6XprfkF8RQQKoQVG33xT88H7wi8Uk1B1CC7YAs69Gi");
  });

  it("a mainnet token that calls itself USDC but is not USDC's mint (no authorities, still blocked)", async () => {
    const { client: c } = client();
    const fake = await getTokenSafety(c, SAFETY_EXAMPLES.usdcLookalike, { rpcFetch: rpc().fetch });
    assert.equal(fake.data.mintAuthority?.status, "none");
    assert.equal(fake.data.freezeAuthority?.status, "none");
    assert.deepEqual(fake.data.blocks, [
      "It calls itself USDC, but USDC's mint is EPjF…Dt1v: this is a different token.",
    ]);
    assert.equal(fake.data.coingecko.untrustedSymbol, "USDC");
  });

  it("the design's safety scene: a USDC variant someone can mint and freeze, GT score 11", () => {
    const v = judgeToken({
      read: read(
        "Es9vFakeUsdc11111111111111111111111111h7Qx",
        mintBody({ mintAuthority: STRANGER, freezeAuthority: STRANGER }),
      ),
      cluster: "mainnet",
      info: info({ symbol: "USDC", gtScore: 11, mintAuthority: "yes", freezeAuthority: "yes" }),
    });
    assert.equal(v.ok, false);
    assert.equal(v.blocks.length, 3);
    assert.match(v.blocks[0] ?? "", /^Not on our token list, and someone can still mint more of it/);
    assert.match(v.blocks[1] ?? "", /^Not on our token list, and someone can still freeze it/);
    assert.match(v.blocks[2] ?? "", /^It calls itself USDC/);
    assert.ok(v.notes.includes("GT score 11 / 100 — low: few people trade or trust it."));
  });

  it("a known token whose authority moved to someone else", () => {
    const v = judgeToken({
      read: read(
        USDC_MINT,
        mintBody({ mintAuthority: KNOWN_TOKENS[USDC_MINT]?.mintAuthority?.address ?? null, freezeAuthority: STRANGER }),
      ),
      cluster: "mainnet",
      info: info({ symbol: "USDC", mintAuthority: "yes", freezeAuthority: "yes" }),
    });
    assert.equal(v.freezeAuthority?.status, "changed");
    assert.deepEqual(v.blocks, ["USDC's freeze authority is now 4hQx…m2Rp, not Circle's 7dGb…Crar."]);
  });

  it("a known token that gains an authority it never had", () => {
    const v = judgeToken({
      read: read(JUP_MINT, mintBody({ mintAuthority: STRANGER })),
      cluster: "mainnet",
      info: info({ symbol: "JUP", mintAuthority: "yes", freezeAuthority: "no" }),
    });
    assert.equal(v.mintAuthority?.status, "added");
    assert.deepEqual(v.blocks, ["4hQx…m2Rp can now mint more JUP, which had no mint authority."]);
  });

  it("an issuer giving up its authority is safer, and passes", () => {
    const v = judgeToken({
      read: read(USDC_MINT, mintBody({ mintAuthority: KNOWN_TOKENS[USDC_MINT]?.mintAuthority?.address ?? null })),
      cluster: "mainnet",
      info: info({ symbol: "USDC", mintAuthority: "yes", freezeAuthority: "no" }),
    });
    assert.equal(v.ok, true);
    assert.equal(v.freezeAuthority?.text, "Circle can no longer freeze USDC.");
  });

  it("CoinGecko and the chain disagree: blocks until they agree", () => {
    const v = judgeToken({
      read: read(JUP_MINT, recording("mint-jup.json").body),
      cluster: "mainnet",
      info: info({ symbol: "JUP", mintAuthority: "no", freezeAuthority: "yes" }),
    });
    assert.deepEqual(v.blocks, [
      "CoinGecko says JUP has freeze authority, but the chain says no one has it: checking again before trusting either.",
    ]);
  });

  it("a honeypot flag blocks", () => {
    const v = judgeToken({
      read: read("x", mintBody({})),
      cluster: "mainnet",
      info: info({ symbol: "CAT", isHoneypot: "yes", mintAuthority: "no", freezeAuthority: "no" }),
    });
    assert.deepEqual(v.blocks, ["CoinGecko flags this token as a honeypot: it may not be sellable."]);
  });

  it("without CoinGecko's info an unknown mainnet token blocks; a known one passes on the chain alone", () => {
    const unknown = judgeToken({ read: read("x", mintBody({})), cluster: "mainnet", info: { status: "not-listed" } });
    assert.deepEqual(unknown.blocks, ["CoinGecko has no record of this token on Solana."]);
    const down = judgeToken({ read: read("x", mintBody({})), cluster: "mainnet", info: { status: "unavailable" } });
    assert.equal(down.ok, false);
    const usdc = judgeToken({
      read: read(USDC_MINT, recording("mint-usdc.json").body),
      cluster: "mainnet",
      info: { status: "unavailable" },
    });
    assert.equal(usdc.ok, true);
  });

  it("a CoinGecko 404 is 'not listed'; other failures are 'unavailable'", async () => {
    const missing = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    const t = testClient(
      [
        { match: (u) => u.pathname.includes(missing), status: 404, body: { errors: [{ status: "404" }] } },
        { match: () => true, status: 500, body: "down" },
      ],
      NOW,
    );
    const r = rpc({ [`${SOLANA_MAINNET_RPC} ${missing}`]: mintBody({}) });
    const a = await getTokenSafety(t.client, missing, { rpcFetch: r.fetch });
    assert.equal(a.data.coingecko.status, "not-listed");
    const b = await getTokenSafety(t.client, USDC_MINT, { rpcFetch: r.fetch });
    assert.equal(b.data.coingecko.status, "unavailable");
    assert.equal(b.data.ok, true);
    assert.equal(b.fetchedAt, NOW);
  });

  it("Token-2022: a permanent delegate blocks; metadata does not", () => {
    const t22 = (ext: Array<[number, Buffer]>) =>
      judgeToken({
        read: read("x", mintBody({ program: TOKEN_2022_PROGRAM_ID, extensions: ext })),
        cluster: "mainnet",
        info: info({ symbol: "ABC", mintAuthority: "no", freezeAuthority: "no" }),
      });
    assert.equal(t22([[18, Buffer.alloc(64, 1)]]).ok, true);
    const delegate = t22([[12, decode58(STRANGER)]]);
    assert.deepEqual(delegate.blocks, [
      "This token uses the Token-2022 PermanentDelegate feature: someone can move or burn tokens out of any holder's account.",
    ]);
    // An unset delegate (all zeros) does nothing.
    assert.equal(t22([[12, Buffer.alloc(32)]]).ok, true);
    assert.match(t22([[99, Buffer.alloc(2)]]).blocks[0] ?? "", /Unknown\(99\).*does not cover yet/);
  });

  it("Token-2022 features with an authority block; with none they are fixed and pass", () => {
    const t22 = (type: number, value: Buffer) =>
      judgeToken({
        read: read("x", mintBody({ program: TOKEN_2022_PROGRAM_ID, extensions: [[type, value]] })),
        cluster: "mainnet",
        info: info({ symbol: "ABC", mintAuthority: "no", freezeAuthority: "no" }),
      });
    const multiplier = Buffer.alloc(24, 7);
    // ScaledUiAmount (25): authority, then the multiplier and its schedule.
    assert.deepEqual(t22(25, Buffer.concat([decode58(STRANGER), multiplier])).blocks, [
      "This token uses the Token-2022 ScaledUiAmount feature: someone can change the multiplier that sets how its amounts are shown.",
    ]);
    assert.equal(t22(25, Buffer.concat([Buffer.alloc(32), multiplier])).ok, true);
    // InterestBearingConfig (10): rate authority, then timestamps and rates.
    assert.equal(t22(10, Buffer.concat([decode58(STRANGER), Buffer.alloc(20, 3)])).ok, false);
    assert.equal(t22(10, Buffer.concat([Buffer.alloc(32), Buffer.alloc(20, 3)])).ok, true);
    // Pausable (26): authority, then the paused flag. No authority and not paused does nothing; stuck paused blocks.
    assert.equal(t22(26, Buffer.alloc(33)).ok, true);
    assert.equal(t22(26, Buffer.concat([Buffer.alloc(32), Buffer.from([1])])).ok, false);
    assert.equal(t22(26, Buffer.concat([decode58(STRANGER), Buffer.from([0])])).ok, false);
  });

  it("a Token-2022 multisig (355 bytes) is not a mint", () => {
    const r = read("x", mintBody({ program: TOKEN_2022_PROGRAM_ID, extensions: [], length: 355 }));
    assert.equal(r.kind, "not-a-mint");
  });

  it("no account, or not a mint", () => {
    assert.deepEqual(
      judgeToken({ read: read(USDC_MINT, noAccount()), cluster: "devnet", info: { status: "not-listed" } }).blocks,
      ["There is no token at EPjF…Dt1v on Solana devnet."],
    );
    assert.match(
      judgeToken({ read: read("x", mintBody({ length: 165 })), cluster: "devnet", info: { status: "not-listed" } })
        .blocks[0] ?? "",
      /is not a token mint/,
    );
  });

  it("the vault blocks when any token does, naming it", async () => {
    const { client: c } = client();
    const r = rpc({ [`${SOLANA_DEVNET_RPC} ${SAFETY_EXAMPLES.devnetUsdc}`]: mintBody({ mintAuthority: STRANGER }) });
    const v = await checkVaultTokens(c, [{ mint: SAFETY_EXAMPLES.devnetUsdc, standsFor: USDC_MINT }], {
      rpcFetch: r.fetch,
    });
    assert.equal(v.data.ok, false);
    assert.deepEqual(v.data.blocks, [
      "USDC (devnet test token): 4hQx…m2Rp can now mint more devnet test USDC, which had no mint authority.",
    ]);
  });
});

describe("token safety: look-alikes", () => {
  it("folds Unicode look-alikes, punctuation and suffixes onto the known symbols", () => {
    for (const symbol of ["USDC", "UЅDC", "USDC\u200b", "ＵＳＤＣ", "u.s.d.c", "U$DC", "USDC.e", "xUSDC"]) {
      assert.equal(lookAlikeOf(symbol, "")?.symbol, "USDC", symbol);
    }
    assert.equal(lookAlikeOf("WSOL", "")?.symbol, "SOL");
    assert.equal(lookAlikeOf("S0L", "")?.symbol, "SOL");
    assert.equal(lookAlikeOf("JITOSOL2", "")?.symbol, "JitoSOL");
    assert.equal(lookAlikeOf("XYZ", "USD Coin")?.symbol, "USDC");
    assert.equal(lookAlikeOf("XYZ", "Jupiter")?.symbol, "JUP");
    // Short symbols must match whole: other SOL tokens and Jupiter's other tokens pass this rule.
    for (const symbol of ["mSOL", "bSOL", "JLP", "BONK", "USDT", ""])
      assert.equal(lookAlikeOf(symbol, ""), undefined, symbol);
    assert.equal(lookAlikeOf("JLP", "Jupiter Perps LP"), undefined);
  });

  it("a Cyrillic 'UЅDC' with no authorities blocks", () => {
    const t = judgeToken({
      read: read("x", mintBody({})),
      cluster: "mainnet",
      info: info({ symbol: "UЅDC", mintAuthority: "no", freezeAuthority: "no" }),
    });
    assert.deepEqual(t.blocks, ["It calls itself USDC, but USDC's mint is EPjF…Dt1v: this is a different token."]);
  });
});

describe("token safety: failures and edges", () => {
  it("a devnet mint that is not one of our test tokens blocks", () => {
    const t = judgeToken({ read: read(JUP_MINT, mintBody({})), cluster: "devnet", info: { status: "not-listed" } });
    assert.deepEqual(t.blocks, ["Not one of our devnet test tokens: only those can be checked on devnet."]);
  });

  it("an empty token list blocks: the vault's tokens could not be loaded", async () => {
    const { client: c } = client();
    const v = await checkVaultTokens(c, [], { rpcFetch: rpc().fetch });
    assert.equal(v.data.ok, false);
    assert.deepEqual(v.data.blocks, ["No tokens to check: the vault's token list is empty."]);
  });

  it("retries a rate-limited RPC read, and turns a read that keeps failing into a block", async () => {
    const { client: c } = client();
    const recorded = rpc();
    let calls = 0;
    const flaky: RpcFetch = async (url, init) => {
      calls++;
      if (calls === 1) return { status: 429, text: async () => "Too many requests" };
      return recorded.fetch(url, init);
    };
    const ok = await getTokenSafety(c, JUP_MINT, { rpcFetch: flaky, retryDelayMs: 0 });
    assert.equal(calls, 2);
    assert.equal(ok.data.ok, true);

    calls = 0;
    const down: RpcFetch = async () => {
      calls++;
      return { status: 503, text: async () => "unavailable" };
    };
    const blocked = await getTokenSafety(c, JUP_MINT, { rpcFetch: down, retryDelayMs: 0 });
    assert.equal(calls, 3);
    assert.equal(blocked.data.ok, false);
    assert.equal(blocked.data.slot, null);
    assert.deepEqual(blocked.data.blocks, [
      "Could not read JUP's mint account on Solana mainnet just now: checking again before trusting it.",
    ]);

    // A 400 will not change on a retry.
    calls = 0;
    const bad: RpcFetch = async () => {
      calls++;
      return { status: 400, text: async () => "bad request" };
    };
    assert.equal((await getTokenSafety(c, JUP_MINT, { rpcFetch: bad, retryDelayMs: 0 })).data.ok, false);
    assert.equal(calls, 1);
  });
});

describe("base58", () => {
  it("round-trips a key", () => {
    assert.equal(base58(decode58(STRANGER)), STRANGER);
  });
});
