import { decodeVault } from "@familiar/sol-program";
import {
  ComputeBudgetProgram,
  type Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  associatedTokenAddress,
  createAtaIdempotent,
  NATIVE_MINT,
  positionAddress,
  readWhirlpool,
  solVaultAddress,
  syncNative,
  TOKEN_PROGRAM,
  tickArrayAddress,
  tickArrayStart,
  toRaw,
  VAULT_PROGRAM,
  vaultInstruction,
  WHIRLPOOL_PROGRAM,
  type WhirlpoolState,
} from "./vault-tx.ts";

/**
 * The owner's own moves on a live vault's screen (DES-1017): Add liquidity, Remove and Collect, as familiar_vault
 * transactions the owner signs in Phantom. The program has no "take part of a position" or "collect fees only"
 * instruction, so those are built from the ones it has (all owner-only or owner-or-agent, with no tier checks for the
 * owner):
 *
 * - Add: `deposit` each token from the owner's wallet (SOL wrapped first), then, while a position is open,
 *   `increase_liquidity` on the same range with what the deposit can fill. What doesn't fit stays idle in the vault.
 * - Collect: `close_position` (its tokens and every uncollected fee come into the vault) and `open_position` on the same
 *   range in the same transaction, with all but 0.01% of the old liquidity. One transaction runs at one price, so what
 *   the close gives back always covers the reopening; the fees and that sliver stay idle.
 * - Remove: two signatures when a position is open. First the close and a reopening with the share that stays
 *   (nothing reopens for "all"), then, read again from the chain, `withdraw` of exactly what leaves: every idle token
 *   for "all", else the idle tokens less the share of the idle ones from before that stays. A single transaction would
 *   have to name withdraw amounts before it knows the price it lands at.
 *
 * An owner's open or close also clears the agent's move budget and an opening restarts the LP job's cooldown (the
 * program's own rules); the screen says so.
 */

export interface FundsPosition {
  address: PublicKey;
  mint: PublicKey;
  /** Who paid the position's rent: the close pays it back to them. */
  funder: PublicKey;
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
}

/** What the owner's moves need of a vault, read from the chain. */
export interface FundsState {
  vault: PublicKey;
  owner: PublicKey;
  pool: WhirlpoolState;
  decimals: [number, number];
  tokenA: PublicKey;
  tokenB: PublicKey;
  /** Raw units of token A and token B outside the position. */
  idle: [bigint, bigint];
  position: FundsPosition | null;
  /** The liquid staking token the LST job holds, when the vault has one: a Remove takes its share too. */
  lst: { account: PublicKey; mint: PublicKey; amount: bigint } | null;
}

/**
 * What a Remove whose first step landed still has to send, kept as its inputs (not amounts), so the amounts come from
 * the chain when it is sent: the idle tokens and staking token before the close, the share, and the position the first
 * step leaves (the reopened one, or none). Only a vault that shows exactly that position is one the first step made.
 */
export interface RemoveRest {
  beforeIdle: [bigint, bigint];
  beforeLst: bigint;
  share: ShareBps;
  /** The reopened position's address, or null when nothing reopened. */
  leaves: PublicKey | null;
  /** When the first step landed, ms: a saved rest older than REST_TTL_MS is dropped. */
  at: number;
}

/** How long the sheet keeps an unsent second step across a closed sheet or a reload. */
export const REST_TTL_MS = 3_600_000;

/** A RemoveRest as JSON-safe strings (the sheet keeps it per vault), and back; null when missing, corrupt or old. */
export const restToJson = (r: RemoveRest) =>
  JSON.stringify({
    beforeIdle: r.beforeIdle.map(String),
    beforeLst: String(r.beforeLst),
    share: r.share,
    leaves: r.leaves?.toBase58() ?? null,
    at: r.at,
  });
export function restFromJson(text: string | null, now = Date.now()): RemoveRest | null {
  if (!text) return null;
  try {
    const o = JSON.parse(text) as {
      beforeIdle: [string, string];
      beforeLst: string;
      share: number;
      leaves: string | null;
      at: number;
    };
    if (!Number.isInteger(o.share) || o.share < 1 || o.share > ALL) return null;
    if (!Number.isFinite(o.at) || now - o.at > REST_TTL_MS || o.at > now) return null;
    return {
      beforeIdle: [BigInt(o.beforeIdle[0]), BigInt(o.beforeIdle[1])],
      beforeLst: BigInt(o.beforeLst),
      share: o.share,
      leaves: o.leaves === null ? null : new PublicKey(o.leaves),
      at: o.at,
    };
  } catch {
    return null;
  }
}

/** Whether the vault shows the position a Remove's first step leaves: then (and only then) that step landed. */
const shows = (s: FundsState, leaves: PublicKey | null) =>
  leaves === null ? s.position === null : Boolean(s.position?.address.equals(leaves));

/** A share of the vault, in basis points (10 000 = all of it). */
export type ShareBps = number;
export const ALL: ShareBps = 10_000;

/** The price move the add and the reopenings ride out before they land (as the agent's opening does). */
const PRICE_BAND = 0.005;
/** The old liquidity a reopening in the same transaction leaves out, for Orca's rounding up. */
const REOPEN_KEEP_BACK = 10_000n;
/** Compute for a close and an open in one transaction (about twice what one Orca call takes). */
const CLOSE_AND_OPEN_UNITS = 400_000;
const U64_MAX = (1n << 64n) - 1n;

const u64At = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(at, true);
const i32At = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getInt32(at, true);

/** An SPL token account's amount (bytes 64..72). */
export function tokenAmountOf(data: Uint8Array): bigint {
  if (data.length < 72) throw new Error("not a token account");
  return u64At(data, 64);
}

/** Orca's Position account: liquidity and range. */
export function decodePositionRange(data: Uint8Array): Pick<FundsPosition, "liquidity" | "tickLower" | "tickUpper"> {
  if (data.length < 96) throw new Error("not an Orca Position account");
  return {
    liquidity: u64At(data, 72) + (u64At(data, 80) << 64n),
    tickLower: i32At(data, 88),
    tickUpper: i32At(data, 92),
  };
}

/**
 * Reads the vault, its pool, its idle tokens and its position. Throws when the account isn't a familiar_vault vault.
 * The token accounts are read at the vault's slot or later, so a lagging node can't mix old balances with a new vault.
 */
export async function readFunds(connection: Connection, vault: PublicKey): Promise<FundsState> {
  const { context, value: info } = await connection.getAccountInfoAndContext(vault, "confirmed");
  if (!info) throw new Error("vault account not found on this cluster");
  if (!info.owner.equals(VAULT_PROGRAM)) throw new Error("that account is not a familiar_vault vault");
  const v = decodeVault(info.data);
  if (v.allowedPrograms[0] !== WHIRLPOOL_PROGRAM.toBase58())
    throw new Error("this vault uses another Whirlpool program");
  const none = PublicKey.default.toBase58();
  const hasPosition = v.position !== none;
  const hasLst = v.lstAccount !== none;
  const tokenA = new PublicKey(v.tokenA);
  const tokenB = new PublicKey(v.tokenB);
  const [pool, accounts] = await Promise.all([
    readWhirlpool(connection, new PublicKey(v.whirlpool)),
    connection.getMultipleAccountsInfo(
      [
        tokenA,
        tokenB,
        hasPosition ? new PublicKey(v.position) : tokenA,
        ...(hasLst ? [new PublicKey(v.lstAccount)] : []),
      ],
      { commitment: "confirmed", minContextSlot: context.slot },
    ),
  ]);
  const [a, b, p, l] = accounts;
  if (!a || !b) throw new Error("the vault's token accounts were not found");
  let position: FundsPosition | null = null;
  if (hasPosition) {
    if (!p) throw new Error("the vault's position was not found");
    position = {
      address: new PublicKey(v.position),
      mint: new PublicKey(v.positionMint),
      funder: new PublicKey(v.positionFunder),
      ...decodePositionRange(p.data),
    };
  }
  return {
    vault,
    owner: new PublicKey(v.owner),
    pool,
    decimals: [v.decimalsA, v.decimalsB],
    tokenA,
    tokenB,
    idle: [tokenAmountOf(a.data), tokenAmountOf(b.data)],
    position,
    lst:
      hasLst && l
        ? { account: new PublicKey(v.lstAccount), mint: new PublicKey(v.lstMint), amount: tokenAmountOf(l.data) }
        : null,
  };
}

// ------------------------------------------------------------------------------------------------------ math

const sqrtAtTick = (tick: number) => Math.sqrt(1.0001 ** tick);
const sqrtOf = (pool: WhirlpoolState) => Number(pool.sqrtPriceX64) / 2 ** 64;

/** Raw token amounts (floats) in a range for `liquidity` at sqrt price `sp`. */
export function amountsFor(liquidity: number, sp: number, sl: number, su: number): [number, number] {
  if (sp <= sl) return [liquidity * (1 / sl - 1 / su), 0];
  if (sp >= su) return [0, liquidity * (su - sl)];
  return [liquidity * (1 / sp - 1 / su), liquidity * (sp - sl)];
}

/** The most liquidity raw amounts `a` and `b` fill in a range at sqrt price `sp`. */
export function fitLiquidity(a: number, b: number, sp: number, sl: number, su: number): number {
  if (sp <= sl) return a / (1 / sl - 1 / su);
  if (sp >= su) return b / (su - sl);
  return Math.min(a / (1 / sp - 1 / su), b / (sp - sl));
}

const BAND = [Math.sqrt(1 - PRICE_BAND), 1, Math.sqrt(1 + PRICE_BAND)];

/** The most a liquidity takes of each token anywhere in the price band, raw, rounded up with room for Orca's rounding. */
function bandMax(liquidity: number, sp: number, sl: number, su: number): [bigint, bigint] {
  const all = BAND.map((f) => amountsFor(liquidity, sp * f, sl, su));
  const up = (v: number) => BigInt(Math.ceil(v * 1.01)) + 1n;
  return [up(Math.max(...all.map((x) => x[0]))), up(Math.max(...all.map((x) => x[1])))];
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** What a position's liquidity holds now, raw (the close gives this back, plus fees). */
export function positionAmounts(s: FundsState): [number, number] {
  if (!s.position) return [0, 0];
  const { liquidity, tickLower, tickUpper } = s.position;
  return amountsFor(Number(liquidity), sqrtOf(s.pool), sqrtAtTick(tickLower), sqrtAtTick(tickUpper));
}

/**
 * The liquidity a deposit adds to the open position: what the raw amounts fill at the worse end of the price band,
 * less 0.1% for rounding; when the band would cut it below half of what they fill now (a deposit of mostly one token),
 * what they fill now less 2%. 0 when there is no position or the amounts fill nothing.
 */
export function addedLiquidity(s: FundsState, raw: [bigint, bigint]): bigint {
  if (!s.position) return 0n;
  const sp = sqrtOf(s.pool);
  const sl = sqrtAtTick(s.position.tickLower);
  const su = sqrtAtTick(s.position.tickUpper);
  const fit = (sqrt: number) => fitLiquidity(Number(raw[0]), Number(raw[1]), sqrt, sl, su);
  const now = fit(sp);
  const banded = Math.min(...BAND.map((f) => fit(sp * f))) * 0.999;
  const liquidity = banded >= now * 0.5 ? banded : now * 0.98;
  return liquidity > 0 ? BigInt(Math.floor(liquidity)) : 0n;
}

/** The liquidity a reopening keeps of the old position: `keep` of it (basis points), less 0.01% for rounding. */
export function keptLiquidity(liquidity: bigint, keep: ShareBps): bigint {
  const kept = (liquidity * BigInt(Math.max(0, Math.min(ALL, keep)))) / BigInt(ALL);
  return kept - (kept + REOPEN_KEEP_BACK - 1n) / REOPEN_KEEP_BACK;
}

/**
 * The liquidity the reopening asks for. The close gives each token back rounded down and the opening takes it rounded
 * up, so on a side that holds only a few raw units the 0.01% keep-back is less than the one unit of rounding: there the
 * kept liquidity shrinks until that side needs at most what the close returns plus what sits idle, less one unit.
 */
export function reopenLiquidity(s: FundsState, keep: ShareBps): bigint {
  const p = s.position;
  if (!p || keep <= 0) return 0n;
  let kept = keptLiquidity(p.liquidity, keep);
  const held = positionAmounts(s);
  for (const i of [0, 1] as const) {
    const a = held[i];
    if (!(a > 1e-9)) continue;
    const room = Math.floor(a - 1e-6) + Number(s.idle[i]) - 1;
    if (room >= a * (1 - 1 / Number(REOPEN_KEEP_BACK))) continue;
    const fit = room > 0 ? BigInt(Math.floor((Number(p.liquidity) * room) / a)) : 0n;
    if (fit < kept) kept = fit;
  }
  // Past 1% less than asked the reopening would quietly be a much smaller position (or none): refuse instead.
  if (kept * 100n < keptLiquidity(p.liquidity, keep) * 99n)
    throw new Error("the price sits on the edge of the range right now; try again in a moment");
  return kept;
}

/**
 * The second step of a Remove: what leaves the vault, raw, from its idle tokens read before the first step and
 * after it. "All" takes every idle token; a share takes the idle tokens less the share of the old idle ones that stays,
 * so the fees the close collected leave with it. Never more than is idle now, never below 0.
 */
export function withdrawAmounts(before: [bigint, bigint], after: [bigint, bigint], share: ShareBps): [bigint, bigint] {
  if (share >= ALL) return [...after];
  const stays = BigInt(ALL - Math.max(0, share));
  return [0, 1].map((i) => {
    const kept = ((before[i] as bigint) * stays + BigInt(ALL) - 1n) / BigInt(ALL);
    const out = (after[i] as bigint) - kept;
    return out < 0n ? 0n : min(out, after[i] as bigint);
  }) as [bigint, bigint];
}

// ------------------------------------------------------------------------------------------------------ instructions

/** SPL Token CloseAccount: a wrapped-SOL account's lamports (its balance and rent) go back to the owner as SOL. */
export function closeTokenAccount(account: PublicKey, owner: PublicKey) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: account, isWritable: true, isSigner: false },
      { pubkey: owner, isWritable: true, isSigner: false },
      { pubkey: owner, isWritable: false, isSigner: true },
    ],
    data: Buffer.from([9]),
  });
}

const mints = (s: FundsState) => [s.pool.mintA, s.pool.mintB] as const;
const vaultTokens = (s: FundsState) => [s.tokenA, s.tokenB] as const;

function poolAccounts(s: FundsState, tickLower: number, tickUpper: number) {
  const spacing = s.pool.tickSpacing;
  return {
    vault: s.vault,
    whirlpool: s.pool.address,
    vaultTokenA: s.tokenA,
    vaultTokenB: s.tokenB,
    tokenVaultA: s.pool.vaultA,
    tokenVaultB: s.pool.vaultB,
    tickArrayLower: tickArrayAddress(s.pool.address, tickArrayStart(tickLower, spacing)),
    tickArrayUpper: tickArrayAddress(s.pool.address, tickArrayStart(tickUpper, spacing)),
    whirlpoolProgram: WHIRLPOOL_PROGRAM,
  };
}

/**
 * Add liquidity: deposit `raw` of each token from the owner's wallet (SOL wrapped, and the wrap account closed after so
 * its rent comes back), then add what fits to the open position's range. `added` is 0 when it all stays idle.
 */
export function addInstructions(
  s: FundsState,
  raw: [bigint, bigint],
): { ixs: TransactionInstruction[]; added: bigint } {
  const owner = s.owner;
  const ixs: TransactionInstruction[] = [];
  for (const i of [0, 1] as const) {
    const amount = raw[i];
    if (amount <= 0n) continue;
    const mint = mints(s)[i];
    const from = associatedTokenAddress(mint, owner);
    const native = mint.equals(NATIVE_MINT);
    if (native) {
      ixs.push(
        createAtaIdempotent(owner, from, owner, mint),
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: from, lamports: amount }),
        syncNative(from),
      );
    }
    ixs.push(vaultInstruction("deposit", { amount }, { owner, vault: s.vault, from, to: vaultTokens(s)[i] }));
    if (native) ixs.push(closeTokenAccount(from, owner));
  }
  if (ixs.length === 0) throw new Error("nothing to add");
  const added = addedLiquidity(s, raw);
  if (s.position && added > 0n) {
    const p = s.position;
    const sl = sqrtAtTick(p.tickLower);
    const su = sqrtAtTick(p.tickUpper);
    const need = bandMax(Number(added), sqrtOf(s.pool), sl, su);
    // Orca takes only what the liquidity needs; the maxima keep it to what this deposit and the idle tokens cover.
    const max = [0, 1].map((i) => min(need[i] as bigint, (raw[i] as bigint) + (s.idle[i] as bigint)));
    ixs.push(
      vaultInstruction(
        "increase_liquidity",
        { liquidity: added, tokenMaxA: max[0], tokenMaxB: max[1], reference: null },
        {
          authority: owner,
          position: p.address,
          positionTokenAccount: associatedTokenAddress(p.mint, s.vault),
          ...poolAccounts(s, p.tickLower, p.tickUpper),
        },
      ),
    );
  }
  return { ixs, added: s.position ? added : 0n };
}

/**
 * Close the position (its tokens and fees into the vault) and, when `keep` is above 0, open the same range again with
 * that share of the old liquidity, in one transaction. `newMint` is a fresh key that co-signs the opening.
 */
export function closeAndReopenInstructions(
  s: FundsState,
  keep: ShareBps,
  newMint: PublicKey | null,
): { ixs: TransactionInstruction[]; reopened: bigint } {
  const p = s.position;
  if (!p) throw new Error("this vault has no open position");
  const owner = s.owner;
  const accounts = poolAccounts(s, p.tickLower, p.tickUpper);
  const close = vaultInstruction(
    "close_position",
    // Mins of 0: the owner signs this; closing never trades.
    { tokenMinA: 0n, tokenMinB: 0n, reference: null },
    {
      authority: owner,
      position: p.address,
      positionMint: p.mint,
      positionTokenAccount: associatedTokenAddress(p.mint, s.vault),
      positionFunder: p.funder,
      ...accounts,
    },
  );
  const reopened = keep > 0 && newMint ? reopenLiquidity(s, keep) : 0n;
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: CLOSE_AND_OPEN_UNITS }), close];
  if (reopened > 0n && newMint) {
    ixs.push(
      vaultInstruction(
        "open_position",
        {
          tickLower: p.tickLower,
          tickUpper: p.tickUpper,
          liquidity: reopened,
          // No cap: the close and the opening run at one price in one transaction, so a cap protects nothing and
          // would only fail the move when the price moved while Phantom was open. Orca takes what the liquidity needs.
          tokenMaxA: U64_MAX,
          tokenMaxB: U64_MAX,
          reference: null,
        },
        {
          authority: owner,
          position: positionAddress(newMint),
          positionMint: newMint,
          positionTokenAccount: associatedTokenAddress(newMint, s.vault),
          ...accounts,
        },
      ),
    );
  }
  return { ixs, reopened };
}

/** Collect: the close takes the fees into the vault and the same range opens again with nearly all of the liquidity. */
export function collectInstructions(s: FundsState, newMint: PublicKey) {
  if (!s.position || s.position.liquidity === 0n) throw new Error("this vault has no position to collect from");
  return closeAndReopenInstructions(s, ALL, newMint);
}

/**
 * Withdraw raw amounts of each token (and `lst` of the staking token) to the owner's wallet: the owner's token account
 * is created when missing, and SOL is unwrapped (the owner's wrapped-SOL account closed, so wrapped SOL already in it
 * comes back as SOL too) so it lands as plain SOL.
 */
export function withdrawInstructions(s: FundsState, raw: [bigint, bigint], lst = 0n): TransactionInstruction[] {
  const owner = s.owner;
  const solVault = solVaultAddress(s.vault);
  const ixs: TransactionInstruction[] = [];
  const legs: [PublicKey, PublicKey, bigint][] = [
    [mints(s)[0], vaultTokens(s)[0], raw[0]],
    [mints(s)[1], vaultTokens(s)[1], raw[1]],
    ...(s.lst ? [[s.lst.mint, s.lst.account, lst] as [PublicKey, PublicKey, bigint]] : []),
  ];
  for (const [mint, from, amount] of legs) {
    if (amount <= 0n) continue;
    const to = associatedTokenAddress(mint, owner);
    ixs.push(
      createAtaIdempotent(owner, to, owner, mint),
      vaultInstruction("withdraw", { amount }, { owner, vault: s.vault, solVault, from, to }),
    );
    if (mint.equals(NATIVE_MINT)) ixs.push(closeTokenAccount(to, owner));
  }
  return ixs;
}

// ------------------------------------------------------------------------------------------------------ flows

/**
 * Signs and sends instructions as the owner (Phantom on the screen, a key in the rehearsal script), with `signers`
 * co-signing; "rejected" when the owner turned it down.
 */
export type OwnerSend = (ixs: TransactionInstruction[], signers: Keypair[]) => Promise<string | "rejected">;

/**
 * The transactions that landed. `complete` is false when a Remove's first step landed and its second did not
 * (turned down or failed): `rest` is what it still has to send, `error` why it stopped, if it failed.
 */
export type FundsResult =
  | { signatures: string[]; complete: true }
  | { signatures: string[]; complete: false; rest: RemoveRest; error?: string }
  | "rejected";

function ownedBy(s: FundsState, owner: PublicKey): FundsState {
  if (!s.owner.equals(owner)) throw new Error("only the vault's owner can do this; connect the owner's wallet");
  return s;
}

/** Add liquidity of `amounts` (whole tokens A and B): one signature. */
export async function runAdd(
  connection: Connection,
  vault: PublicKey,
  owner: PublicKey,
  amounts: [number, number],
  send: OwnerSend,
  symbols?: [string, string],
): Promise<FundsResult> {
  const s = ownedBy(await readFunds(connection, vault), owner);
  // The screen's amounts are in its token order: SOL must sit on the same side as the pool's native mint.
  if (symbols && ([0, 1] as const).some((i) => (symbols[i] === "SOL") !== mints(s)[i].equals(NATIVE_MINT)))
    throw new Error("this vault's tokens are in another order than the screen's; reload the page");
  const raw: [bigint, bigint] = [toRaw(amounts[0], s.decimals[0]), toRaw(amounts[1], s.decimals[1])];
  const r = await send(addInstructions(s, raw).ixs, []);
  return r === "rejected" ? r : { signatures: [r], complete: true };
}

/** Collect: one signature. */
export async function runCollect(
  connection: Connection,
  vault: PublicKey,
  owner: PublicKey,
  send: OwnerSend,
): Promise<FundsResult> {
  const s = ownedBy(await readFunds(connection, vault), owner);
  const mint = Keypair.generate();
  const r = await send(collectInstructions(s, mint.publicKey).ixs, [mint]);
  return r === "rejected" ? r : { signatures: [r], complete: true };
}

/**
 * The staking token a Remove sends, as the pool tokens' `withdrawAmounts`: all of it for "all", else what is there
 * now less the share of the old amount that stays.
 */
export function lstAmount(before: bigint, now: bigint, share: ShareBps): bigint {
  return withdrawAmounts([before, 0n], [now, 0n], share)[0];
}

/** How long a Remove waits for its first step to show in what the node reads, and how often it looks. */
const SETTLE_MS = 30_000;
const SETTLE_EVERY_MS = 1_000;

/**
 * Reads the vault again until it shows the position the first step leaves (`leaves`, or none): a node behind the one
 * that confirmed would give the idle tokens from before the close, and the withdrawal would send too little. A read
 * that throws (a rate limit, a node short of the slot) is read again. Throws when it never shows.
 */
async function readAfterClose(
  read: () => Promise<FundsState>,
  leaves: PublicKey | null,
  wait: (ms: number) => Promise<void>,
): Promise<FundsState> {
  for (let waited = 0; ; waited += SETTLE_EVERY_MS) {
    let failed: unknown = null;
    try {
      const s = await read();
      if (shows(s, leaves)) return s;
    } catch (error) {
      failed = error;
    }
    if (waited >= SETTLE_MS)
      throw failed instanceof Error ? failed : new Error("the node doesn’t show the first step’s position");
    await wait(SETTLE_EVERY_MS);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Remove `share` (basis points) of the vault to the owner's wallet: with a position open, first the close and the
 * reopening of what stays (`onStep(1)`), then the withdrawal read again from the chain (`onStep(2)`); without one,
 * only the withdrawal. When the first step landed and the second didn't, the result says what is left to send
 * (`rest`), which `runWithdraw` sends without closing anything again. `read` and `wait` are for tests.
 */
export async function runRemove(
  connection: Connection,
  vault: PublicKey,
  owner: PublicKey,
  share: ShareBps,
  send: OwnerSend,
  onStep: (step: 1 | 2, of: 1 | 2) => void = () => {},
  read: () => Promise<FundsState> = () => readFunds(connection, vault),
  wait: (ms: number) => Promise<void> = sleep,
): Promise<FundsResult> {
  if (!(share > 0 && share <= ALL)) throw new Error("choose how much to remove");
  const before = ownedBy(await read(), owner);
  if (!before.position) {
    const raw = withdrawAmounts(before.idle, before.idle, share);
    const have = before.lst?.amount ?? 0n;
    const lst = lstAmount(have, have, share);
    if (raw[0] === 0n && raw[1] === 0n && lst === 0n) return { signatures: [], complete: true };
    onStep(1, 1);
    const r = await send(withdrawInstructions(before, raw, lst), []);
    return r === "rejected" ? r : { signatures: [r], complete: true };
  }
  onStep(1, 2);
  // "All" reopens nothing: no new position key to co-sign (a signer the transaction doesn't name fails it).
  const mint = share < ALL ? Keypair.generate() : null;
  const { ixs, reopened } = closeAndReopenInstructions(before, ALL - share, mint?.publicKey ?? null);
  const leaves = mint && reopened > 0n ? positionAddress(mint.publicKey) : null;
  const beforeLst = before.lst?.amount ?? 0n;
  const rest = (): RemoveRest => ({ beforeIdle: before.idle, beforeLst, share, leaves, at: Date.now() });
  let r1: string | "rejected";
  try {
    r1 = await send(ixs, leaves ? [mint as Keypair] : []);
  } catch (error) {
    // A send whose confirmation failed (`landedUnknown`) may have landed: look before saying it didn't. Only the
    // position this step makes proves it landed: another one (the agent moved first) does not. Any other throw (the
    // program refused, the simulation failed) means nothing landed, and is said at once.
    if ((error as { landedUnknown?: boolean } | null)?.landedUnknown !== true) throw error;
    const landed = await readAfterClose(read, leaves, wait).catch(() => null);
    if (landed)
      return {
        signatures: [],
        complete: false,
        rest: rest(),
        error: "the first step landed, but its confirmation failed",
      };
    throw error;
  }
  if (r1 === "rejected") return r1;
  const signatures = [r1];
  // From here the position is closed: whatever goes wrong, the result keeps the first signature and what is left.
  try {
    const after = await readAfterClose(read, leaves, wait);
    const raw = withdrawAmounts(before.idle, after.idle, share);
    const lst = lstAmount(beforeLst, after.lst?.amount ?? 0n, share);
    if (raw[0] === 0n && raw[1] === 0n && lst === 0n) return { signatures, complete: true };
    onStep(2, 2);
    const r2 = await send(withdrawInstructions(after, raw, lst), []);
    if (r2 === "rejected") return { signatures, complete: false, rest: rest() };
    signatures.push(r2);
    return { signatures, complete: true };
  } catch (error) {
    return {
      signatures,
      complete: false,
      rest: rest(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * The second step of a Remove whose first step landed: the amounts come from the vault now (the share of what the
 * close freed, as in the first try), no more than it holds, without closing anything again. Refuses unless the vault
 * shows the position the first step left: anything else means the vault moved on, and the rest no longer applies.
 */
export async function runWithdraw(
  connection: Connection,
  vault: PublicKey,
  owner: PublicKey,
  rest: RemoveRest,
  send: OwnerSend,
  read: () => Promise<FundsState> = () => readFunds(connection, vault),
  wait: (ms: number) => Promise<void> = sleep,
): Promise<FundsResult> {
  ownedBy(await read(), owner);
  // A node behind gets the retry window before the vault counts as moved on.
  const s = await readAfterClose(read, rest.leaves, wait).catch(() => null);
  if (!s) throw new Error("the vault moved on since the first step: Discard, then Remove again");
  const raw = withdrawAmounts(rest.beforeIdle, s.idle, rest.share);
  const lst = lstAmount(rest.beforeLst, s.lst?.amount ?? 0n, rest.share);
  if (raw[0] === 0n && raw[1] === 0n && lst === 0n) return { signatures: [], complete: true };
  const r = await send(withdrawInstructions(s, raw, lst), []);
  return r === "rejected" ? r : { signatures: [r], complete: true };
}
