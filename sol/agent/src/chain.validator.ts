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
 *     the owner signs it and the answer is confirmed against the chain.
 * The market data and the council model are the demo ones, pointed at this pool's price and mints.
 *
 * Set EVIDENCE_FILE to write what happened as JSON.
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
import { chainTime, createMarket, fund, type Market, send, wrapSolInstructions } from "../../program/tests/support.ts";
import { Agent } from "./app.ts";
import { chainProgram, FeeTotals } from "./chain.ts";
import { demoModel, demoSignals, FakeData } from "./fake.ts";
import type { ProgramAction, TokenCheck, VaultProgram } from "./ports.ts";
import { systemClock } from "./ports.ts";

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

  it("finds the vault, moves its range alone within the tier, and asks the owner over it", async () => {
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

    if (process.env.EVIDENCE_FILE) writeFileSync(process.env.EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  });
});
