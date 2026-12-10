import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BorshInstructionCoder } from "@anchor-lang/core";
import { idl } from "@familiar/sol-program";
import {
  ComputeBudgetProgram,
  type Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ALL,
  addedLiquidity,
  addInstructions,
  amountsFor,
  closeAndReopenInstructions,
  collectInstructions,
  decodePositionRange,
  type FundsState,
  keptLiquidity,
  type OwnerSend,
  positionAmounts,
  reopenLiquidity,
  restFromJson,
  restToJson,
  runRemove,
  runWithdraw,
  tokenAmountOf,
  withdrawAmounts,
  withdrawInstructions,
} from "./vault-funds.ts";
import {
  associatedTokenAddress,
  NATIVE_MINT,
  positionAddress,
  solVaultAddress,
  TOKEN_PROGRAM,
  VAULT_PROGRAM,
} from "./vault-tx.ts";

const coder = new BorshInstructionCoder(idl as never);
const vaultIxs = (ixs: TransactionInstruction[]) =>
  ixs
    .filter((ix) => ix.programId.equals(VAULT_PROGRAM))
    .map((ix) => {
      const out = coder.decode(ix.data);
      assert.ok(out, "Anchor decodes the instruction");
      return { ...(out as { name: string; data: Record<string, unknown> }), keys: ix.keys };
    });
const big = (v: unknown) => BigInt(String(v));

const key = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 7)));
const owner = key(1);
const USDC = key(2);
// SOL at $142.38 (raw price 142.38e6 / 1e9), a range of ticks around it.
const pool = {
  address: key(3),
  tickSpacing: 64,
  sqrtPriceX64: BigInt(Math.round(Math.sqrt(0.14238) * 2 ** 64)),
  tickCurrent: -19_493,
  mintA: NATIVE_MINT,
  mintB: USDC,
  vaultA: key(4),
  vaultB: key(5),
};
const position = {
  address: key(6),
  mint: key(7),
  funder: key(9),
  liquidity: 5_000_000_000n,
  tickLower: -20_032,
  tickUpper: -18_944,
};
const state: FundsState = {
  vault: key(8),
  owner,
  pool,
  decimals: [9, 6],
  tokenA: key(10),
  tokenB: key(11),
  idle: [20_000_000n, 3_000_000n],
  position,
  lst: null,
};

/** The size the wallet sends: the message plus a signature slot for every signer it names. */
function size(ixs: TransactionInstruction[]): number {
  const tx = new Transaction({ feePayer: owner, recentBlockhash: key(12).toBase58() }).add(...ixs);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
}

describe("vault funds math", () => {
  it("keeps a share of the liquidity, less 0.01% for rounding", () => {
    assert.equal(keptLiquidity(10_000_000n, ALL), 9_999_000n);
    assert.equal(keptLiquidity(10_000_000n, 5_000), 4_999_500n);
    assert.equal(keptLiquidity(10_000_000n, 0), 0n);
  });

  it("withdraws every idle token for all, and leaves the staying share of the old idle ones for a part", () => {
    assert.deepEqual(withdrawAmounts([100n, 50n], [1_100n, 950n], ALL), [1_100n, 950n]);
    // 40%: 60% of the old idle stays (60 and 30), the rest leaves, fees included.
    assert.deepEqual(withdrawAmounts([100n, 50n], [500n, 410n], 4_000), [440n, 380n]);
    // Without a position the idle tokens don't change: 40% of them.
    assert.deepEqual(withdrawAmounts([100n, 50n], [100n, 50n], 4_000), [40n, 20n]);
    // Never below 0 (something else spent idle tokens between the steps).
    assert.deepEqual(withdrawAmounts([100n, 50n], [10n, 50n], 4_000), [0n, 20n]);
  });

  it("puts what the deposit fills into the position, inside what it deposits at any price in the band", () => {
    const raw: [bigint, bigint] = [100_000_000n, 14_000_000n];
    const added = addedLiquidity(state, raw);
    assert.ok(added > 0n);
    const sp = Number(pool.sqrtPriceX64) / 2 ** 64;
    for (const f of [Math.sqrt(0.995), 1, Math.sqrt(1.005)]) {
      const [a, b] = amountsFor(Number(added), sp * f, Math.sqrt(1.0001 ** -20_032), Math.sqrt(1.0001 ** -18_944));
      assert.ok(a <= Number(raw[0]) && b <= Number(raw[1]), `fits at the band point ${f}`);
    }
    assert.equal(addedLiquidity({ ...state, position: null }, raw), 0n);
  });

  it("reads Orca's position and a token account", () => {
    const d = new Uint8Array(216);
    const v = new DataView(d.buffer);
    v.setBigUint64(72, 7n, true);
    v.setBigUint64(80, 1n, true);
    v.setInt32(88, -20_032, true);
    v.setInt32(92, -18_944, true);
    assert.deepEqual(decodePositionRange(d), { liquidity: (1n << 64n) + 7n, tickLower: -20_032, tickUpper: -18_944 });
    const t = new Uint8Array(165);
    new DataView(t.buffer).setBigUint64(64, 123n, true);
    assert.equal(tokenAmountOf(t), 123n);
    const [a, b] = positionAmounts(state);
    assert.ok(a > 0 && b > 0);
  });
});

describe("vault funds instructions", () => {
  it("add: wraps SOL, deposits both, closes the wrap account, and adds to the open range", () => {
    const raw: [bigint, bigint] = [100_000_000n, 14_000_000n];
    const { ixs, added } = addInstructions(state, raw);
    const wsol = associatedTokenAddress(NATIVE_MINT, owner);
    const ours = vaultIxs(ixs);
    assert.deepEqual(
      ours.map((i) => i.name),
      ["deposit", "deposit", "increase_liquidity"],
    );
    assert.equal(big(ours[0]?.data.amount), raw[0]);
    assert.equal(ours[0]?.keys[2]?.pubkey.toBase58(), wsol.toBase58());
    assert.equal(ours[0]?.keys[3]?.pubkey.toBase58(), state.tokenA.toBase58());
    assert.equal(big(ours[1]?.data.amount), raw[1]);
    assert.equal(ours[1]?.keys[3]?.pubkey.toBase58(), state.tokenB.toBase58());
    const inc = ours[2];
    assert.ok(inc);
    assert.equal(big(inc.data.liquidity), added);
    assert.ok(big(inc.data.token_max_a) <= raw[0] + state.idle[0]);
    assert.ok(big(inc.data.token_max_b) <= raw[1] + state.idle[1]);
    assert.equal(inc.data.reference, null);
    assert.equal(inc.keys[0]?.pubkey.toBase58(), owner.toBase58());
    assert.equal(inc.keys[3]?.pubkey.toBase58(), position.address.toBase58());
    // The wrap account is closed after the deposit so its rent comes back.
    const close = ixs.findIndex((ix) => ix.programId.equals(TOKEN_PROGRAM) && ix.data[0] === 9);
    assert.ok(close > ixs.findIndex((ix) => ix.programId.equals(VAULT_PROGRAM)));
    assert.equal(ixs[close]?.keys[0]?.pubkey.toBase58(), wsol.toBase58());
    assert.ok(size(ixs) <= 1232, `add fits one transaction (${size(ixs)} bytes)`);
  });

  it("add with no position open: only the deposit, the tokens stay idle", () => {
    const { ixs, added } = addInstructions({ ...state, position: null }, [0n, 5_000_000n]);
    assert.equal(added, 0n);
    assert.deepEqual(
      vaultIxs(ixs).map((i) => i.name),
      ["deposit"],
    );
    assert.equal(
      ixs.some((ix) => ix.programId.equals(TOKEN_PROGRAM)),
      false,
    );
  });

  it("collect: close and open the same range in one transaction with nearly all the liquidity", () => {
    const mint = Keypair.generate().publicKey;
    const { ixs, reopened } = collectInstructions(state, mint);
    assert.ok(ixs[0]?.programId.equals(ComputeBudgetProgram.programId));
    const [close, open] = vaultIxs(ixs);
    assert.equal(close?.name, "close_position");
    assert.equal(big(close?.data.token_min_a), 0n);
    assert.equal(close?.keys[3]?.pubkey.toBase58(), position.address.toBase58());
    assert.equal(close?.keys[4]?.pubkey.toBase58(), position.mint.toBase58());
    // The rent goes back to whoever paid it (here the agent key).
    assert.equal(close?.keys[12]?.pubkey.toBase58(), position.funder.toBase58());
    assert.equal(open?.name, "open_position");
    assert.equal(open?.data.tick_lower, position.tickLower);
    assert.equal(open?.data.tick_upper, position.tickUpper);
    assert.equal(big(open?.data.liquidity), reopened);
    assert.equal(reopened, keptLiquidity(position.liquidity, ALL));
    assert.equal(open?.keys[3]?.pubkey.toBase58(), positionAddress(mint).toBase58());
    assert.equal(open?.keys[4]?.pubkey.toBase58(), mint.toBase58());
    assert.equal(open?.keys[4]?.isSigner, true);
    assert.ok(size(ixs) <= 1232, `close + open fits one transaction (${size(ixs)} bytes)`);
    assert.throws(() => collectInstructions({ ...state, position: null }, mint), /no position/);
  });

  it("remove all, step 1: the close alone", () => {
    const { ixs, reopened } = closeAndReopenInstructions(state, 0, Keypair.generate().publicKey);
    assert.equal(reopened, 0n);
    assert.deepEqual(
      vaultIxs(ixs).map((i) => i.name),
      ["close_position"],
    );
  });

  it("remove, step 2: withdraws to the owner's accounts and unwraps SOL", () => {
    const ixs = withdrawInstructions(state, [50_000_000n, 7_000_000n]);
    const ours = vaultIxs(ixs);
    assert.deepEqual(
      ours.map((i) => [i.name, big(i.data.amount)]),
      [
        ["withdraw", 50_000_000n],
        ["withdraw", 7_000_000n],
      ],
    );
    const wsol = associatedTokenAddress(NATIVE_MINT, owner);
    assert.deepEqual(
      ours[0]?.keys.slice(0, 5).map((k) => k.pubkey.toBase58()),
      [owner, state.vault, solVaultAddress(state.vault), state.tokenA, wsol].map((k) => k.toBase58()),
    );
    assert.equal(ours[1]?.keys[4]?.pubkey.toBase58(), associatedTokenAddress(USDC, owner).toBase58());
    const closes = ixs.filter((ix) => ix.programId.equals(TOKEN_PROGRAM) && ix.data[0] === 9);
    assert.equal(closes.length, 1);
    assert.equal(closes[0]?.keys[0]?.pubkey.toBase58(), wsol.toBase58());
    assert.deepEqual(withdrawInstructions(state, [0n, 0n]), []);
  });
});

describe("vault funds reopen", () => {
  it("remove a part, step 1: reopens that share of the range with no token cap", () => {
    const mint = Keypair.generate().publicKey;
    const { ixs, reopened } = closeAndReopenInstructions(state, 5_000, mint);
    assert.equal(reopened, keptLiquidity(position.liquidity, 5_000));
    const [, open] = vaultIxs(ixs);
    assert.equal(open?.name, "open_position");
    assert.equal(big(open?.data.liquidity), reopened);
    // Close and open share one price in one transaction: a cap would only fail a move whose price moved meanwhile.
    assert.equal(big(open?.data.token_max_a), (1n << 64n) - 1n);
    assert.equal(big(open?.data.token_max_b), (1n << 64n) - 1n);
  });

  it("shrinks the reopening when one side holds only a few raw units and nothing of it is idle", () => {
    // A tiny position: a few raw units of each token, so Orca's one unit of rounding is more than 0.01% of it.
    const tiny = { ...state, idle: [0n, 0n] as [bigint, bigint], position: { ...position, liquidity: 20_000n } };
    const held = positionAmounts(tiny);
    assert.ok(held[0] > 0 && held[0] < 10_000, `token A holds ${held[0]} raw`);
    const kept = reopenLiquidity(tiny, ALL);
    assert.ok(kept < keptLiquidity(tiny.position.liquidity, ALL));
    const sp = Number(pool.sqrtPriceX64) / 2 ** 64;
    const need = amountsFor(Number(kept), sp, Math.sqrt(1.0001 ** -20_032), Math.sqrt(1.0001 ** -18_944));
    for (const i of [0, 1] as const) {
      if (held[i] > 0) assert.ok(Math.ceil(need[i]) <= Math.floor(held[i]), `side ${i}: ${need[i]} of ${held[i]}`);
    }
    // Smaller still, the fit would be a much smaller position than asked: refuse rather than reopen it quietly.
    assert.throws(
      () => reopenLiquidity({ ...tiny, position: { ...position, liquidity: 2_000n } }, ALL),
      /edge of the range/,
    );
    // A large position keeps the plain 0.01% keep-back.
    assert.equal(reopenLiquidity(state, ALL), keptLiquidity(position.liquidity, ALL));
  });
});

describe("vault funds remove flow", () => {
  const none = {} as Connection;
  const noWait = async () => {};
  /**
   * A remove against scripted chain reads: `steps` are the states the vault shows in turn, where "after" is the
   * vault once the first step landed (the reopened position is the one the flow's mint makes; none for "all").
   */
  function run(
    share: number,
    answers: (string | Error)[],
    steps: (FundsState | "after" | Error)[],
    afterOf = afterState,
  ) {
    const sent: { ixs: TransactionInstruction[]; signers: Keypair[] }[] = [];
    let n = 0;
    let waits = 0;
    const read = async () => {
      const step = steps[Math.min(n++, steps.length - 1)] as FundsState | "after" | Error;
      if (step instanceof Error) throw step;
      if (step !== "after") return step;
      const mint = sent[0]?.signers[0]?.publicKey;
      return afterOf(mint ? positionAddress(mint) : null);
    };
    const send: OwnerSend = async (ixs, signers) => {
      sent.push({ ixs, signers });
      const a = answers[sent.length - 1];
      if (a instanceof Error) throw a;
      return a ?? "rejected";
    };
    const result = runRemove(none, state.vault, owner, share, send, undefined, read, async () => {
      waits += 1;
    });
    return { result, sent, waits: () => waits };
  }
  /** After step 1 of a 50% remove: the reopened position, and the closed half plus fees idle. */
  function afterState(leaves: PublicKey | null): FundsState {
    return {
      ...state,
      idle: [70_000_000n, 9_000_000n],
      position: leaves ? { ...position, address: leaves, mint: key(21) } : null,
    };
  }
  const rest = (leaves: PublicKey | null, share = 5_000) => ({ beforeIdle: state.idle, beforeLst: 0n, share, leaves });
  const strip = (r: unknown) => {
    // `at` is the time the first step landed: checked for being a time, then left out of the comparison.
    const o = r as { rest?: { at?: number } };
    if (o?.rest) {
      assert.equal(typeof o.rest.at, "number");
      delete o.rest.at;
    }
    return r;
  };
  const leavesOf = (sent: { signers: Keypair[] }[]) =>
    sent[0]?.signers[0] ? positionAddress(sent[0].signers[0].publicKey) : null;

  it("waits for the node to show the first step's position, then withdraws from what it shows", async () => {
    const { result, sent, waits } = run(5_000, ["s1", "s2"], [state, state, state, "after"]);
    assert.deepEqual(await result, { signatures: ["s1", "s2"], complete: true });
    assert.equal(waits(), 2, "two stale reads waited for");
    assert.equal(sent[0]?.signers.length, 1, "the new position's mint co-signs step 1");
    const amounts = vaultIxs(sent[1]?.ixs ?? []).map((i) => big(i.data.amount));
    assert.deepEqual(amounts, withdrawAmounts(state.idle, afterState(null).idle, 5_000));
  });

  it("keeps the first signature and what is left when the second is turned down or fails", async () => {
    const turned = run(5_000, ["s1"], [state, "after"]);
    assert.deepEqual(strip(await turned.result), {
      signatures: ["s1"],
      complete: false,
      rest: rest(leavesOf(turned.sent)),
    });
    const failed = run(5_000, ["s1", new Error("blockhash expired")], [state, "after"]);
    assert.deepEqual(strip(await failed.result), {
      signatures: ["s1"],
      complete: false,
      rest: rest(leavesOf(failed.sent)),
      error: "blockhash expired",
    });
    // The node never shows the first step's position: what is left is still known, as the inputs to read it from.
    const stale = run(5_000, ["s1"], [state]);
    assert.deepEqual(strip(await stale.result), {
      signatures: ["s1"],
      complete: false,
      rest: rest(leavesOf(stale.sent)),
      error: "the node doesn’t show the first step’s position",
    });
    assert.equal(await run(5_000, [], [state]).result, "rejected");
  });

  it("reads again after a failed read, and judges a thrown first step by the position it makes", async () => {
    // A read that throws (a rate limit) is read again.
    const flaky = run(5_000, ["s1", "s2"], [state, new Error("429"), "after"]);
    assert.deepEqual(await flaky.result, { signatures: ["s1", "s2"], complete: true });
    // The send threw but the transaction landed: the vault shows its position, so this is a partial.
    const timedOut = Object.assign(new Error("confirmation timed out"), { landedUnknown: true });
    const landed = run(5_000, [timedOut], [state, "after"]);
    assert.deepEqual(strip(await landed.result), {
      signatures: [],
      complete: false,
      rest: rest(leavesOf(landed.sent)),
      error: "the first step landed, but its confirmation failed",
    });
    // The send threw and the agent moved the range meanwhile: another position is no proof, so it is an error.
    // A send that failed outright (the program refused) is said at once, without the wait.
    const refused = run(5_000, [new Error("familiar_vault · OwnerOnly")], [state, "after"]);
    await assert.rejects(refused.result, /OwnerOnly/);
    assert.equal(refused.waits(), 0);
    const moved = run(
      5_000,
      [Object.assign(new Error("blockhash not found"), { landedUnknown: true })],
      [state, "after"],
      () => ({
        ...afterState(null),
        position: { ...position, address: key(50) },
      }),
    );
    await assert.rejects(moved.result, /blockhash not found/);
  });

  it("all: the close names no extra signer, and the LST leaves with the rest", async () => {
    const lst = { account: key(30), mint: key(31), amount: 4_000_000n };
    const closed: FundsState = { ...state, lst, position: null, idle: [90_000_000n, 11_000_000n] };
    const { result, sent } = run(ALL, ["s1", "s2"], [{ ...state, lst }, closed]);
    assert.deepEqual(await result, { signatures: ["s1", "s2"], complete: true });
    assert.equal(sent[0]?.signers.length, 0);
    const legs = vaultIxs(sent[1]?.ixs ?? []).map((i) => [i.keys[3]?.pubkey.toBase58(), big(i.data.amount)]);
    assert.deepEqual(legs, [
      [state.tokenA.toBase58(), 90_000_000n],
      [state.tokenB.toBase58(), 11_000_000n],
      [lst.account.toBase58(), 4_000_000n],
    ]);
    await assert.rejects(
      runRemove(
        none,
        state.vault,
        key(40),
        ALL,
        async () => "x",
        undefined,
        async () => state,
        noWait,
      ),
      /owner/,
    );
  });

  it("send the rest: reads the amounts from the vault now, only while it shows the first step's position", async () => {
    const leaves = key(60);
    const r0 = { ...rest(leaves), beforeLst: 4_000_000n, at: Date.now() };
    const lst = { account: key(30), mint: key(31), amount: 4_000_000n };
    const now: FundsState = { ...afterState(leaves), lst };
    const sent: TransactionInstruction[][] = [];
    const send: OwnerSend = async (ixs) => {
      sent.push(ixs);
      return `s${sent.length}`;
    };
    assert.deepEqual(await runWithdraw(none, state.vault, owner, r0, send, async () => now), {
      signatures: ["s1"],
      complete: true,
    });
    const amounts = vaultIxs(sent[0] ?? []).map((i) => big(i.data.amount));
    // The tokens and the LST alike: what is there now less the share of the old that stays (LST: 4M − 2M).
    assert.deepEqual(amounts, [...withdrawAmounts(state.idle, now.idle, 5_000), 2_000_000n]);
    // Run again after it landed (its confirmation threw): the LST already left, so only what is above the kept share.
    const later: FundsState = {
      ...now,
      idle: [state.idle[0] / 2n, state.idle[1] / 2n],
      lst: { ...lst, amount: 2_000_000n },
    };
    assert.deepEqual(await runWithdraw(none, state.vault, owner, r0, send, async () => later), {
      signatures: [],
      complete: true,
    });
    // The vault moved on (another position, or none when one was expected): refuse.
    await assert.rejects(
      runWithdraw(none, state.vault, owner, r0, send, async () => state),
      /moved on/,
    );
    await assert.rejects(
      runWithdraw(none, state.vault, owner, r0, send, async () => afterState(null), noWait),
      /moved on/,
    );
    // Saved across a reload; dropped when corrupt, out of range or old.
    assert.deepEqual(restFromJson(restToJson(r0)), r0);
    assert.equal(restFromJson("not json"), null);
    assert.equal(restFromJson(restToJson({ ...r0, share: 0 })), null);
    assert.equal(restFromJson(restToJson({ ...r0, at: Date.now() - 2 * 3_600_000 })), null);
  });
});
