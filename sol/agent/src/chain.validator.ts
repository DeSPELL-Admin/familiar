/**
 * End-to-end on a local solana-test-validator (never devnet): the council acts on a real familiar_vault through
 * sol/program's adapter, `SOL_AGENT_PROGRAM=chain` as main.ts wires it.
 *
 *   pnpm -C sol/agent test:validator
 *
 * Needs the built program (`anchor build` in sol/program: target/deploy/familiar_vault.so). Starts its own validator
 * (RPC 8971, ws 8972, faucet 9971, gossip 8071, dynamic 8340-8370) with Orca Whirlpool and its devnet config cloned
 * (a read of devnet; nothing is sent there), makes throwaway keys, and with sol/program's test market:
 *   - the owner creates a vault for the agent key, deposits, sets LP Tier 2 and places the first range;
 *   - the agent finds the vault in its list and a meeting moves the range alone, on chain;
 *   - with LP Tier 1 the next move is over the tier: the owner is asked, the sign screen gets a fresh transaction,
 *     the owner signs it and the answer is confirmed against the chain (a move with a swap, as a rehearsal's is);
 *   - the council's own move, without a swap (DES-965): a position out of range is closed and reopened next to the
 *     price with no swap in the transaction, and a move past LP Tier 1's one-width shift goes to the owner, who signs
 *     a transaction without a swap too;
 *   - a second pool without SOL (DES-991): a JUP/USDC-like vault (two 6-decimal tokens, the base as token B) runs next
 *     to the SOL vault on one agent; its out-of-range position moves next to the price on the 6/6 tick grid without a
 *     swap, the reference check names JUP, and its LST job holds without reading a stake pool.
 * The market data and the council model are the demo ones, pointed at this pool's price and mints.
 *
 * Set EVIDENCE_FILE to write what happened as JSON (to its name with ".chain" before the extension: the Memo test
 * writes EVIDENCE_FILE itself).
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import anchor from "@anchor-lang/core";
import { type FamiliarVault, idl, PROGRAM_ID } from "@familiar/sol-program";
import {
  createKeyPairSignerFromBytes,
  getBase58Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  chainTime,
  createMarket,
  createPairMarket,
  fund,
  type Market,
  send,
  TICK_SPACING,
  wrapSolInstructions,
} from "../../program/tests/support.ts";
import { Agent } from "./app.ts";
import { chainProgram, enrolledVaults, FeeTotals } from "./chain.ts";
import { demoModel, demoSignals, FakeData } from "./fake.ts";
import { JUP_USDC, PairedProgram, type PoolProfile, PoolProfiles, pairName, SOL_USDC } from "./pairs.ts";
import type { ProgramAction, RangeCandidate, TokenCheck, VaultPair, VaultProgram } from "./ports.ts";
import { systemClock } from "./ports.ts";
import { ENTER_LABEL, EXIT_LABEL, nextToPrice, OUT_LABEL, shiftWidths } from "./scoring.ts";
import { lpModel } from "./test-helpers.ts";

const RPC_PORT = 8971;
const HTTP = `http://127.0.0.1:${RPC_PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const ledger = path.resolve(here, "../test-ledger/chain");
const programSo = path.resolve(here, "../../program/target/deploy/familiar_vault.so");
const bin = path.join(homedir(), ".local/share/solana/install/active_release/bin");
const SOL = BigInt(LAMPORTS_PER_SOL);
const USDC = 1_000_000n;
/** Waits at Tiers 1, 2 and 3, in seconds: short enough to wait out here. */
const COOLDOWNS: [number, number, number] = [30, 6, 2];

const { AnchorProvider, BN, Program, Wallet } = anchor;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let validator: ChildProcess | null = null;
const connection = new Connection(HTTP, "confirmed");

async function health(): Promise<string> {
  const res = await fetch(HTTP, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  return ((await res.json()) as { result?: string }).result ?? "";
}

async function waitFor<T>(what: string, fn: () => Promise<T | null>, timeoutMs = 120_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value !== null) return value;
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

function passing(mint: string, symbol: string): TokenCheck {
  return { mint, symbol, tag: null, cluster: "devnet", ok: true, blocks: [], notes: [] };
}

describe("the vault program on a local validator", { timeout: 600_000, skip: !existsSync(programSo) }, () => {
  const payer = Keypair.generate();
  const owner = Keypair.generate();
  const agentKey = Keypair.generate();
  let market: Market;
  let vault: PublicKey;
  let vaultAddress: string;
  let adapter: VaultProgram;

  /** The owner's wallet: signs a prepared owner transaction as it is and sends it. */
  async function ownerSends(base64: string): Promise<string> {
    const signer = await createKeyPairSignerFromBytes(owner.secretKey);
    const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(base64));
    const signed = await partiallySignTransaction([signer.keyPair], decoded);
    const signature = await connection.sendRawTransaction(Buffer.from(getTransactionEncoder().encode(signed)));
    await waitFor("the owner's transaction", async () => {
      const { value } = await connection.getSignatureStatus(signature);
      if (value?.err) throw new Error(`owner transaction failed: ${JSON.stringify(value.err)}`);
      return value?.confirmationStatus === "confirmed" || value?.confirmationStatus === "finalized" ? true : null;
    });
    return signature;
  }

  async function ownerDoes(action: ProgramAction): Promise<string> {
    return ownerSends((await adapter.prepare(vaultAddress, action, "owner", null)).base64);
  }

  async function waitForChain(iso: string | null): Promise<void> {
    if (!iso) return;
    const target = Math.ceil(Date.parse(iso) / 1000);
    while ((await chainTime(connection)) < target) await sleep(500);
  }

  before(async () => {
    validator = spawn(
      path.join(bin, "solana-test-validator"),
      [
        "--ledger",
        ledger,
        "--reset",
        "--quiet",
        "--bind-address",
        "127.0.0.1",
        "--rpc-port",
        String(RPC_PORT),
        "--faucet-port",
        "9971",
        "--gossip-port",
        "8071",
        "--dynamic-port-range",
        "8340-8370",
        "--slots-per-epoch",
        "432000",
        // Orca Whirlpool and its devnet config and 64-spacing fee tier: read from devnet once, as sol/program's tests do.
        "--url",
        "https://api.devnet.solana.com",
        "--clone-upgradeable-program",
        "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
        "--clone",
        "FcrweFY1G9HJAHG5inkGB6pKg1HZ6x9UC2WioAfWrGkR",
        "--clone",
        "nhg1SS1hNFnJKZrJ9FBf3L6SxTjwEnkehN7dmAbg25t",
        "--bpf-program",
        PROGRAM_ID,
        programSo,
      ],
      { stdio: "ignore" },
    );
    await waitFor("the validator", async () => ((await health()) === "ok" ? true : null));
    const airdrop = await connection.requestAirdrop(payer.publicKey, 5_000 * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(airdrop, "confirmed");
    for (const k of [owner, agentKey]) await fund(connection, payer, k.publicKey, 50 * LAMPORTS_PER_SOL);
    market = await createMarket(connection, payer, [owner.publicKey], { arrays: [-1, 0, 1] });
    await send(connection, owner, wrapSolInstructions(owner.publicKey, 20n * SOL));

    const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
    const program = new Program<FamiliarVault>(idl as unknown as FamiliarVault, provider);
    const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];
    vault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), market.whirlpool.toBuffer()]);
    vaultAddress = vault.toBase58();
    const vaultTokenA = getAssociatedTokenAddressSync(NATIVE_MINT, vault, true);
    const vaultTokenB = getAssociatedTokenAddressSync(market.usdc, vault, true);
    const from = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner.publicKey);
    await send(connection, owner, [
      await program.methods
        .createVault({
          agent: agentKey.publicKey,
          caps: [3, 3, 3, 3],
          cooldowns: [COOLDOWNS, COOLDOWNS, COOLDOWNS, COOLDOWNS],
          maxReferenceAgeSecs: 120,
          maxReferenceDeviationBps: 200,
        })
        .accountsPartial({
          owner: owner.publicKey,
          whirlpool: market.whirlpool,
          mintA: NATIVE_MINT,
          mintB: market.usdc,
          vault,
          solVault: pda([Buffer.from("sol"), vault.toBuffer()]),
          vaultTokenA,
          vaultTokenB,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction(),
      await program.methods
        .deposit(new BN((12n * SOL).toString()))
        .accountsPartial({
          owner: owner.publicKey,
          vault,
          from: from(NATIVE_MINT),
          to: vaultTokenA,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
      await program.methods
        .deposit(new BN((1_500n * USDC).toString()))
        .accountsPartial({
          owner: owner.publicKey,
          vault,
          from: from(market.usdc),
          to: vaultTokenB,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
    ]);
    // The agent key as the server holds it: base58 of the 64-byte secret.
    adapter = new FeeTotals(chainProgram({ rpc: HTTP, agent: getBase58Decoder().decode(agentKey.secretKey) }));
  });

  after(() => {
    // web3.js keeps a websocket that reconnects forever once the validator is gone: close it first.
    (connection as unknown as { _rpcWebSocket?: { close(): void } })._rpcWebSocket?.close();
    validator?.kill("SIGTERM");
  });

  it("finds the vault, moves its range alone within the tier, and asks the owner over it (with a swap)", async () => {
    const evidence: Record<string, unknown> = { vault: vaultAddress, pool: market.whirlpool.toBase58() };

    // The owner: LP Tier 2, then the first range around the price.
    await ownerDoes({ kind: "set_tier", job: "lp", tier: 2 });
    await ownerDoes({ kind: "move_range", lower: 140, upper: 162 });
    let state = await adapter.read(vaultAddress);
    assert.equal(state.tiers.lp.tier, 2);
    assert.equal(state.mints.jitoSol, null);

    const clock = systemClock;
    const data = new FakeData(clock);
    data.tokens = {
      [state.mints.sol]: passing(state.mints.sol, "SOL"),
      [state.mints.usdc]: passing(state.mints.usdc, "USDC"),
    };
    data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    data.rebalance = { ...data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    data.lst = { ...data.lst, idleSol: 0, needSol: 0 };
    data.hedge = { ...data.hedge, justMoved: false };
    const candidates = (shift: number, swapUsd: number) => {
      const r = state.range;
      return [
        { ...data.candidates[0], lower: r.lower, upper: r.upper } as (typeof data.candidates)[number],
        {
          id: "price" as const,
          label: "Center on price",
          lower: r.lower * shift,
          upper: r.upper * shift,
          feeUsd: 10,
          lvrUsd: 0.5,
          costUsd: 0.1,
          swapUsd,
          narrower: false,
        },
      ];
    };

    const agent = new Agent({
      data,
      stakePool: data,
      program: adapter,
      model: demoModel(),
      memoWriter: null,
      cluster: { custom: HTTP },
      clock,
      vaults: [],
      listVaults: () => adapter.list(),
    });
    // The vault the owner just made is found on its first request.
    assert.equal(await agent.knows(vaultAddress), true);
    assert.deepEqual(agent.vaults, [vaultAddress]);

    // Meeting 1: a move worth 2% of the vault, under LP Tier 2's 25%: the agent sends it.
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.referenceAgeSec = 3;
    data.candidates = candidates(1.03, 0.02 * state.valueUsd);
    const first = await agent.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e" });
    const lp1 = first.decisions.find((d) => d.job === "lp");
    assert.equal(lp1?.outcome.status, "executed", JSON.stringify(lp1?.outcome));
    const moved = await adapter.read(vaultAddress);
    assert.ok(moved.range.lower > state.range.lower * 1.02, `range ${JSON.stringify(moved.range)}`);
    assert.ok(Date.parse(moved.lastActionAt.lp ?? "") >= Date.parse(state.lastActionAt.lp ?? ""));
    evidence.meeting1 = { lp: lp1?.outcome, rangeBefore: state.range, rangeAfter: moved.range };

    // Meeting 2: LP Tier 1 (10%), and a move needing 20% of the vault: the owner is asked.
    await ownerDoes({ kind: "set_tier", job: "lp", tier: 1 });
    state = await adapter.read(vaultAddress);
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.candidates = candidates(1.03, 0.2 * state.valueUsd);
    const second = await agent.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e, over the tier" });
    const lp2 = second.decisions.find((d) => d.job === "lp");
    assert.equal(lp2?.outcome.status, "needs-signature", JSON.stringify(lp2?.outcome));
    const request = agent.store.signatures.find((s) => s.status === "pending" && s.job === "lp");
    assert.ok(request?.transaction, "the request carries the owner's transaction");
    assert.equal(request.reason, "OverTierLimit");

    // The sign screen opens: a fresh transaction, then the owner's wallet signs and sends it.
    const fresh = await agent.executor.refreshTransaction(request.id);
    assert.ok(fresh.transaction && fresh.transactionExpiresAt);
    const signature = await ownerSends(fresh.transaction);
    const signed = await agent.executor.resolve(request.id, { status: "signed", signature });
    assert.equal(signed.status, "signed");
    const after2 = await adapter.read(vaultAddress);
    assert.ok(after2.range.lower > state.range.lower * 1.02, `range ${JSON.stringify(after2.range)}`);
    evidence.meeting2 = { lp: lp2?.outcome, reason: request.reason, ownerSignature: signature, range: after2.range };
    evidence.lastRead = { valueUsd: after2.valueUsd, feesUsd: after2.feesUsd, tiers: after2.tiers };

    record("swapMove", evidence);
  });

  it("moves an out-of-range position next to the price without a swap, and asks the owner past the tier's shift", async () => {
    const evidence: Record<string, unknown> = { vault: vaultAddress };
    // The owner: LP Tier 2 (2 widths alone), then a range above the price from idle SOL, as the adapter opens it
    // without a swap: the position is all SOL, and its price is below the range.
    await ownerDoes({ kind: "set_tier", job: "lp", tier: 2 });
    let state = await adapter.read(vaultAddress);
    await ownerDoes({ kind: "move_range", lower: state.price * 1.08, upper: state.price * 1.24, swap: false });
    state = await adapter.read(vaultAddress);
    assert.ok(state.price < state.range.lower, `price ${state.price} below ${JSON.stringify(state.range)}`);
    assert.equal(state.holdings.lpUsdc, 0, "the position above the price holds no USDC");
    assert.ok(state.holdings.lpSol > 0);

    const clock = systemClock;
    const data = new FakeData(clock);
    data.tokens = {
      [state.mints.sol]: passing(state.mints.sol, "SOL"),
      [state.mints.usdc]: passing(state.mints.usdc, "USDC"),
    };
    data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    data.rebalance = { ...data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    data.lst = { ...data.lst, idleSol: 0, needSol: 0 };
    data.hedge = { ...data.hedge, justMoved: false };
    // move_economics as scoring.ts builds it for chain mode: hold, and the range next to the price without a swap.
    const noSwapCandidates = (s: typeof state) => {
      const next = nextToPrice(s, TICK_SPACING);
      assert.ok(next, "the price is out of the range");
      const hold = { ...data.candidates[0], lower: s.range.lower, upper: s.range.upper } as RangeCandidate;
      const move: RangeCandidate = {
        id: "price" as const,
        // The demo model cites its facts by this label (fake.ts demoModel), as the unit tests name it.
        label: "Center on price",
        lower: next.lower,
        upper: next.upper,
        feeUsd: 10,
        lvrUsd: 0.5,
        costUsd: 0.01,
        swapUsd: 0,
        narrower: false,
        swap: false as const,
        movedUsd: s.holdings.lpSol * s.price + (s.holdings.lpUsdc ?? 0),
        shiftWidths: shiftWidths(s.range, next),
      };
      return { hold, move };
    };

    const agent = new Agent({
      data,
      stakePool: data,
      program: adapter,
      model: demoModel(),
      memoWriter: null,
      cluster: { custom: HTTP },
      clock,
      vaults: [],
      listVaults: () => adapter.list(),
    });
    assert.equal(await agent.knows(vaultAddress), true);

    // Meeting 1: about half a width to the price, under Tier 2's 2 widths: the agent closes and reopens, no swap.
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.referenceAgeSec = 3;
    const { hold: hold1, move: target } = noSwapCandidates(state);
    data.candidates = [hold1, target];
    const first = await agent.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e, no swap" });
    const lp1 = first.decisions.find((d) => d.job === "lp");
    assert.equal(lp1?.outcome.status, "executed", JSON.stringify(lp1?.outcome));
    const signature1 = lp1.outcome.status === "executed" ? lp1.outcome.signature : null;
    assert.ok(signature1);
    const logs1 = await logsOf(signature1);
    assertNoSwap(logs1);
    const moved = await adapter.read(vaultAddress);
    close(moved.range.lower, target.lower, 1e-6, "lower");
    close(moved.range.upper, target.upper, 1e-6, "upper");
    // No swap: the vault's USDC is what it was; the SOL that does not fit (the 0.5% margin) stays idle.
    close(moved.holdings.usdc, state.holdings.usdc, 1e-6, "USDC");
    assert.ok(moved.holdings.idleSol >= state.holdings.idleSol, "SOL left over stays idle");
    assert.ok(moved.holdings.lpSol > state.holdings.lpSol * 0.98, "the position keeps its SOL");
    evidence.meeting1 = {
      lp: lp1.outcome,
      shiftWidths: target.shiftWidths,
      rangeBefore: state.range,
      rangeAfter: moved.range,
      holdingsBefore: state.holdings,
      holdingsAfter: moved.holdings,
      vaultInstructions: vaultInstructions(logs1),
    };

    // Meeting 2: LP Tier 1 (1 width alone) and a range about 1.5 widths above the price: the owner is asked, the
    // request says how far, and the owner's transaction moves without a swap too.
    await ownerDoes({ kind: "set_tier", job: "lp", tier: 1 });
    await ownerDoes({
      kind: "move_range",
      lower: moved.price * 1.25,
      upper: moved.price * 1.25 * (moved.range.upper / moved.range.lower),
      swap: false,
    });
    state = await adapter.read(vaultAddress);
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    const { hold: hold2, move: far } = noSwapCandidates(state);
    data.candidates = [hold2, far];
    assert.ok((far.shiftWidths ?? 0) > 1, `shift ${far.shiftWidths}`);
    const second = await agent.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e, past the shift" });
    const lp2 = second.decisions.find((d) => d.job === "lp");
    assert.equal(lp2?.outcome.status, "needs-signature", JSON.stringify(lp2?.outcome));
    const request = agent.store.signatures.find((s) => s.status === "pending" && s.job === "lp");
    assert.ok(request?.transaction);
    assert.equal(request.reason, "OverTierLimit");
    assert.equal(request.shift?.allowed, 1);
    close(request.shift?.widths ?? 0, far.shiftWidths ?? 0, 0.02, "shift widths");

    const fresh = await agent.executor.refreshTransaction(request.id);
    assert.ok(fresh.transaction);
    const signature2 = await ownerSends(fresh.transaction);
    assertNoSwap(await logsOf(signature2));
    const signed = await agent.executor.resolve(request.id, { status: "signed", signature: signature2 });
    assert.equal(signed.status, "signed");
    const after2 = await adapter.read(vaultAddress);
    close(after2.range.lower, far.lower, 1e-6, "lower");
    close(after2.holdings.usdc, state.holdings.usdc, 1e-6, "USDC");
    evidence.meeting2 = {
      lp: lp2.outcome,
      reason: request.reason,
      shift: request.shift,
      ownerSignature: signature2,
      rangeBefore: state.range,
      rangeAfter: after2.range,
    };
    record("noSwapMove", evidence);
  });

  it("leaves the pool with the agent key when no range pays its LVR, and comes back from idle without a swap", async () => {
    const evidence: Record<string, unknown> = { vault: vaultAddress };
    // The vault as the scene before left it: LP Tier 1, a position above the price.
    let state = await adapter.read(vaultAddress);
    assert.equal(state.positionOpen, true, "the adapter reports the open position");
    assert.ok(state.tiers.lp.tier >= 1);

    const clock = systemClock;
    const data = new FakeData(clock);
    data.tokens = {
      [state.mints.sol]: passing(state.mints.sol, "SOL"),
      [state.mints.usdc]: passing(state.mints.usdc, "USDC"),
    };
    data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    data.rebalance = { ...data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    data.lst = { ...data.lst, idleSol: 0, needSol: 0 };
    data.hedge = { ...data.hedge, justMoved: false };
    const lpValue = (s: typeof state) => s.holdings.lpSol * s.price + (s.holdings.lpUsdc ?? 0);
    const base = { costUsd: 0.003, swapUsd: 0, narrower: false };
    const agent = (label: string) =>
      new Agent({
        data,
        stakePool: data,
        program: adapter,
        model: lpModel(label),
        memoWriter: null,
        cluster: { custom: HTTP },
        clock,
        vaults: [],
        listVaults: () => adapter.list(),
      });

    // Meeting 1: the range loses more to LVR than it earns, and nothing else pays: the agent closes alone (the gain
    // clears twice the move bar: 0.1% of the vault's value, about $3,300 here).
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.referenceAgeSec = 3;
    data.candidates = [
      { id: "hold", label: "Hold", ...state.range, feeUsd: 0.2, lvrUsd: 20, ...base, costUsd: 0 },
      {
        id: "exit",
        label: EXIT_LABEL,
        ...state.range,
        feeUsd: 0,
        lvrUsd: 0,
        ...base,
        swap: false,
        movedUsd: lpValue(state),
      },
    ];
    const leaving = agent(`${EXIT_LABEL}: gain over holding`);
    assert.equal(await leaving.knows(vaultAddress), true);
    const first = await leaving.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e, leave the pool" });
    const lp1 = first.decisions.find((d) => d.job === "lp");
    assert.equal(lp1?.choice.kind, "close_range", JSON.stringify(lp1));
    assert.equal(lp1.outcome.status, "executed", JSON.stringify(lp1.outcome));
    const signature1 = lp1.outcome.status === "executed" ? lp1.outcome.signature : null;
    assert.ok(signature1);
    const ran1 = vaultInstructions(await logsOf(signature1));
    assert.ok(ran1.includes("ClosePosition") && !ran1.includes("OpenPosition"), `instructions ${ran1.join(", ")}`);
    assert.ok(!ran1.some((name) => /^Swap/.test(name)), `a swap ran: ${ran1.join(", ")}`);
    const out = await adapter.read(vaultAddress);
    assert.equal(out.positionOpen, false);
    assert.equal(out.holdings.lpSol, 0);
    assert.ok((out.moveBudgetUsd ?? 0) > 0, "the close leaves the agent a move budget");
    close(out.range.lower, state.range.lower, 1e-6, "the last range is kept");
    assert.equal((await leaving.vaultView(vaultAddress)).positionOpen, false);
    evidence.leave = {
      lp: lp1.outcome,
      vaultInstructions: ran1,
      holdingsBefore: state.holdings,
      holdingsAfter: out.holdings,
      out,
    };

    // Meeting 2: the last range pays again: the agent reopens it from idle, alone and without a swap.
    state = out;
    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.candidates = [
      { id: "hold", label: OUT_LABEL, ...state.range, feeUsd: 0, lvrUsd: 0, ...base, costUsd: 0 },
      {
        id: "enter",
        label: ENTER_LABEL,
        ...state.range,
        feeUsd: 12,
        lvrUsd: 1,
        ...base,
        swap: false,
        movedUsd: state.moveBudgetUsd ?? 0,
        shiftWidths: 0,
      },
    ];
    const coming = agent(`${ENTER_LABEL}: gain over staying out`);
    assert.equal(await coming.knows(vaultAddress), true);
    const second = await coming.council.meet(vaultAddress, { reason: "owner", detail: "chain e2e, come back" });
    const lp2 = second.decisions.find((d) => d.job === "lp");
    assert.equal(lp2?.choice.kind === "move_range" && lp2.choice.swap, false, JSON.stringify(lp2?.choice));
    assert.equal(lp2?.outcome.status, "executed", JSON.stringify(lp2?.outcome));
    const signature2 = lp2.outcome.status === "executed" ? lp2.outcome.signature : null;
    assert.ok(signature2);
    const ran2 = vaultInstructions(await logsOf(signature2));
    assert.ok(ran2.includes("OpenPosition") && !ran2.includes("ClosePosition"), `instructions ${ran2.join(", ")}`);
    assert.ok(!ran2.some((name) => /^Swap/.test(name)), `a swap ran: ${ran2.join(", ")}`);
    const back = await adapter.read(vaultAddress);
    assert.equal(back.positionOpen, true);
    assert.ok(back.holdings.lpSol > 0, "the position holds the base token again");
    close(back.holdings.usdc, state.holdings.usdc, 1e-6, "no swap: the vault's USDC is what it was");
    close(back.range.lower, state.range.lower, 1e-6, "lower");
    evidence.comeBack = {
      lp: lp2.outcome,
      vaultInstructions: ran2,
      holdingsBefore: state.holdings,
      holdingsAfter: back.holdings,
    };
    record("leaveAndComeBack", evidence);
  });

  it("runs a JUP/USDC vault beside the SOL one, and moves it next to the price on its 6/6 grid without a swap", async () => {
    // A pool without SOL: test USDC and a 6-decimal base token (JUP's stand-in), the base as token B.
    const pair = await createPairMarket(connection, payer, [owner.publicKey]);
    const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
    const program = new Program<FamiliarVault>(idl as unknown as FamiliarVault, provider);
    const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];
    const jupVault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), pair.whirlpool.toBuffer()]);
    const jupAddress = jupVault.toBase58();
    const vaultUsdc = getAssociatedTokenAddressSync(pair.usdc, jupVault, true);
    const vaultBase = getAssociatedTokenAddressSync(pair.base, jupVault, true);
    const from = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner.publicKey);
    await send(connection, owner, [
      await program.methods
        .createVault({
          agent: agentKey.publicKey,
          caps: [3, 3, 3, 3],
          cooldowns: [COOLDOWNS, COOLDOWNS, COOLDOWNS, COOLDOWNS],
          maxReferenceAgeSecs: 120,
          maxReferenceDeviationBps: 200,
        })
        .accountsPartial({
          owner: owner.publicKey,
          whirlpool: pair.whirlpool,
          mintA: pair.usdc,
          mintB: pair.base,
          vault: jupVault,
          solVault: pda([Buffer.from("sol"), jupVault.toBuffer()]),
          vaultTokenA: vaultUsdc,
          vaultTokenB: vaultBase,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction(),
      await program.methods
        .deposit(new BN((1_000n * USDC).toString()))
        .accountsPartial({
          owner: owner.publicKey,
          vault: jupVault,
          from: from(pair.usdc),
          to: vaultUsdc,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
      await program.methods
        .deposit(new BN((4_000n * USDC).toString()))
        .accountsPartial({
          owner: owner.publicKey,
          vault: jupVault,
          from: from(pair.base),
          to: vaultBase,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
    ]);

    // The agent as main.ts wires it in chain mode: one profile per pool, the pair filled on every read, the vault
    // list admitting either pool. (The scoring pools are not read here: the market data is the demo's.)
    const ref = (address: PublicKey, base: string) =>
      ({ address: address.toBase58(), base: { symbol: base }, quote: { symbol: "USDC" } }) as PoolProfile["pool"];
    const profiles = new PoolProfiles([
      { pair: SOL_USDC, pool: ref(market.whirlpool, "SOL"), scoringPool: ref(market.whirlpool, "SOL") },
      { pair: JUP_USDC, pool: ref(pair.whirlpool, "JUP"), scoringPool: ref(pair.whirlpool, "JUP") },
    ]);
    const chain = new PairedProgram(
      new FeeTotals(
        chainProgram({
          rpc: HTTP,
          agent: getBase58Decoder().decode(agentKey.secretKey),
          usdMints: [pair.usdc.toBase58()],
          extras: pairName(profiles),
        }),
      ),
      profiles,
    );
    const evidence: Record<string, unknown> = { vault: jupAddress, pool: pair.whirlpool.toBase58() };

    // The owner: LP Tier 2, then a range above the price from idle base tokens, opened without a swap (all base).
    const ownerJup = async (action: ProgramAction) =>
      ownerSends((await chain.prepare(jupAddress, action, "owner", null)).base64);
    await ownerJup({ kind: "set_tier", job: "lp", tier: 2 });
    let state = await chain.read(jupAddress);
    assert.deepEqual(state.pair, JUP_USDC);
    assert.equal(state.name, "JUP/USDC", "named by its pair, not its mint");
    assert.deepEqual(state.decimals, { base: 6, quote: 6 });
    close(state.price, 0.5, 0.001, "price, USDC per base token");
    await ownerJup({ kind: "move_range", lower: state.price * 1.08, upper: state.price * 1.24, swap: false });
    state = await chain.read(jupAddress);
    assert.ok(state.price < state.range.lower, `price ${state.price} below ${JSON.stringify(state.range)}`);
    assert.ok(state.holdings.lpSol > 0, "the position holds the base token");

    const clock = systemClock;
    const data = new FakeData(clock);
    data.tokens = {
      [state.mints.sol]: passing(state.mints.sol, "JUP"),
      [state.mints.usdc]: passing(state.mints.usdc, "USDC"),
      [market.usdc.toBase58()]: passing(market.usdc.toBase58(), "USDC"),
      [NATIVE_MINT.toBase58()]: passing(NATIVE_MINT.toBase58(), "SOL"),
    };
    data.outsideNow = demoSignals({ oi: null, fundingVs: null });
    data.rebalance = { ...data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    data.hedge = { ...data.hedge, justMoved: false };
    // The reference is asked for the vault's own coin.
    const referenceFor: string[] = [];
    const reference = data.reference.bind(data);
    data.reference = async (vault?: VaultPair) => {
      referenceFor.push(vault?.pair?.coinId ?? "none");
      return reference();
    };
    let stakePoolReads = 0;
    const poolRatio = data.poolRatio.bind(data);
    data.poolRatio = async () => {
      stakePoolReads += 1;
      return poolRatio();
    };
    // move_economics as scoring.ts builds it: hold, and the range next to the price without a swap, on the pair's grid.
    const next = nextToPrice(state, TICK_SPACING);
    assert.ok(next, "the price is out of the range");
    const target: RangeCandidate = {
      id: "price",
      label: "Center on price",
      lower: next.lower,
      upper: next.upper,
      feeUsd: 10,
      lvrUsd: 0.5,
      costUsd: 0.01,
      swapUsd: 0,
      narrower: false,
      swap: false,
      movedUsd: state.holdings.lpSol * state.price + (state.holdings.lpUsdc ?? 0),
      shiftWidths: shiftWidths(state.range, next),
    };
    data.candidates = [
      { ...data.candidates[0], lower: state.range.lower, upper: state.range.upper } as RangeCandidate,
      target,
    ];

    const agent = new Agent({
      data,
      stakePool: data,
      program: chain,
      model: demoModel(),
      memoWriter: null,
      cluster: { custom: HTTP },
      clock,
      vaults: [],
      listVaults: enrolledVaults({
        list: () => chain.list(),
        poolOf: async (v) => (await chain.read(v, { view: true })).pool,
        pools: profiles.pools,
      }),
    });
    assert.equal(await agent.knows(jupAddress), true);
    assert.deepEqual([...agent.vaults].sort(), [vaultAddress, jupAddress].sort(), "both pools' vaults run");

    await waitForChain(state.readyAt.lp);
    data.referencePrice = state.price;
    data.referenceAgeSec = 3;
    const meeting = await agent.council.meet(jupAddress, { reason: "owner", detail: "chain e2e, JUP/USDC" });
    assert.deepEqual(referenceFor, [JUP_USDC.coinId]);
    assert.ok(meeting.checks.some((c) => c.subject === "Pool vs CoinGecko JUP/USD" && c.ok));
    const lp = meeting.decisions.find((d) => d.job === "lp");
    assert.equal(lp?.outcome.status, "executed", JSON.stringify(lp?.outcome));
    const signature = lp.outcome.status === "executed" ? lp.outcome.signature : null;
    assert.ok(signature);
    const logs = await logsOf(signature);
    assertNoSwap(logs);
    const moved = await chain.read(jupAddress);
    // The bounds the council asked for are the ones that opened: they sit on the pool's own 6/6 grid.
    close(moved.range.lower, target.lower, 1e-6, "lower");
    close(moved.range.upper, target.upper, 1e-6, "upper");
    assert.ok(moved.range.lower > moved.price, "next to the price, above it");
    assert.ok(moved.range.lower < state.range.lower, "toward the price");
    close(moved.holdings.usdc, state.holdings.usdc, 1e-6, "USDC");
    const lst = meeting.decisions.find((d) => d.job === "lst");
    assert.equal(lst?.outcome.status, "held");
    assert.match(lst?.outcome.status === "held" ? lst.outcome.reason : "", /JUP has no liquid staking token/);
    assert.equal(stakePoolReads, 0);
    assert.ok(meeting.facts.filter((f) => f.unit === "sol").every((f) => f.token === "JUP"));
    evidence.meeting = {
      lp: lp.outcome,
      lst: lst?.outcome,
      reference: referenceFor,
      shiftWidths: target.shiftWidths,
      rangeBefore: state.range,
      rangeAfter: moved.range,
      priceAfter: moved.price,
      holdingsBefore: state.holdings,
      holdingsAfter: moved.holdings,
      vaultInstructions: vaultInstructions(logs),
      vaults: [...agent.vaults],
    };
    record("jupPair", evidence);
  });

  it("files the owner's chat tier raise, which the owner signs and the chain confirms; a raise whose tier moved expires", async () => {
    // DES-1014: the hedge job, so a raise is shown to be a real set_tier and not a paper approval.
    const before = (await adapter.read(vaultAddress)).tiers.hedge.tier;
    await ownerDoes({ kind: "set_tier", job: "hedge", tier: 0 });
    const agent = new Agent({
      data: new FakeData(systemClock),
      stakePool: new FakeData(systemClock),
      program: adapter,
      model: demoModel(),
      memoWriter: null,
      cluster: { custom: HTTP },
      clock: systemClock,
      vaults: [vaultAddress],
    });

    const request = await agent.executor.requestOwnerTier({ vault: vaultAddress, job: "hedge", tier: 2 });
    assert.equal(request.reason, "OwnerRaise");
    assert.deepEqual(request.choice, { kind: "set_tier", job: "hedge", from: 0, tier: 2 });
    // The sign screen opens: a fresh transaction, which the owner's wallet signs and sends.
    const fresh = await agent.executor.refreshTransaction(request.id);
    assert.ok(fresh.transaction && fresh.transactionExpiresAt);
    const signature = await ownerSends(fresh.transaction);
    // An owner set_tier of another job (its tier unchanged) does not answer it.
    const rebalance = (await adapter.read(vaultAddress)).tiers.rebalance.tier;
    const other = await ownerDoes({ kind: "set_tier", job: "rebalance", tier: rebalance });
    await assert.rejects(agent.executor.resolve(request.id, { status: "signed", signature: other }), /mismatch/);
    const signed = await agent.executor.resolve(request.id, { status: "signed", signature });
    assert.equal(signed.status, "signed");
    assert.equal((await adapter.read(vaultAddress)).tiers.hedge.tier, 2);

    // A raise 2 → 3, then the owner sets Tier 1 from the wallet: the sign screen gets no transaction, nothing changes.
    const stale = await agent.executor.requestOwnerTier({ vault: vaultAddress, job: "hedge", tier: 3 });
    await ownerDoes({ kind: "set_tier", job: "hedge", tier: 1 });
    await assert.rejects(agent.executor.refreshTransaction(stale.id), /at Tier 1 now, not Tier 2/);
    assert.equal(stale.status, "expired");
    assert.equal((await adapter.read(vaultAddress)).tiers.hedge.tier, 1);

    await ownerDoes({ kind: "set_tier", job: "hedge", tier: before });
    record("ownerRaise", { vault: vaultAddress, request: request.id, ownerSignature: signature, stale: stale.id });
  });
});

/** The program instructions a transaction ran, from its logs ("Program log: Instruction: X"). */
function vaultInstructions(logs: readonly string[]): string[] {
  return logs.flatMap((l) => {
    const m = /^Program log: Instruction: (\w+)$/.exec(l);
    return m?.[1] ? [m[1]] : [];
  });
}

/** Nothing swapped anywhere in the transaction: neither the vault's swap nor a Whirlpool swap it calls. */
function assertNoSwap(logs: readonly string[]): void {
  const ran = vaultInstructions(logs);
  assert.ok(ran.includes("ClosePosition") && ran.includes("OpenPosition"), `instructions ${ran.join(", ")}`);
  assert.ok(!ran.some((name) => /^Swap/.test(name)), `a swap ran: ${ran.join(", ")}`);
}

/** A landed transaction's logs; the stored block can trail the status the adapter confirmed it by, so wait for it. */
async function logsOf(signature: string): Promise<string[]> {
  return waitFor(`the logs of ${signature}`, async () => {
    const tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    return tx?.meta?.logMessages ?? null;
  });
}

function close(actual: number, expected: number, tolerance: number, what: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
    `${what}: ${actual} vs ${expected}`,
  );
}

/**
 * EVIDENCE_FILE with ".chain" before its extension: `test:validator` runs memo.validator.ts too, which writes
 * EVIDENCE_FILE itself. One key per test (swapMove, noSwapMove).
 */
const evidenceParts: Record<string, unknown> = {};
function record(part: string, evidence: Record<string, unknown>): void {
  evidenceParts[part] = evidence;
  const file = process.env.EVIDENCE_FILE;
  if (!file) return;
  const ext = path.extname(file);
  writeFileSync(
    `${file.slice(0, file.length - ext.length)}.chain${ext}`,
    `${JSON.stringify(evidenceParts, null, 2)}\n`,
  );
}
