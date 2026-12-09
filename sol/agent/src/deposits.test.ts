import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getBase58Encoder, getBase64Decoder } from "@solana/kit";
import { Agent } from "./app.ts";
import {
  ChainDeposits,
  DEPOSITS_PER_PASS,
  type DepositRpc,
  depositValueOf,
  type Flow,
  flowsOf,
  MAX_SIGNATURES,
  priceNear,
} from "./deposits.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import type { VaultState } from "./ports.ts";

const VAULT = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";
const OTHER_VAULT = "J4oNBbWmDtzRJpY6oUZDrqpzSMsLWnTE9tmjtsuDQv5Y";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OWNER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const DEPOSITED = [111, 141, 26, 45, 161, 35, 100, 57];
const WITHDRAWN = [20, 89, 223, 198, 194, 124, 219, 13];
const TIERS = [126, 9, 150, 127, 199, 123, 136, 1];
const PROGRAM = "9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPOOFER = "Spoof111111111111111111111111111111111111111";

/** A top-level call of `program` that logs `inside` (as the runtime writes it). */
function call(program: string, inside: string[], depth = 1): string[] {
  return [
    `Program ${program} invoke [${depth}]`,
    ...inside,
    `Program ${program} consumed 1000 of 200000 compute units`,
    `Program ${program} success`,
  ];
}

function key(address: string): number[] {
  return [...getBase58Encoder().encode(address)];
}

function u64(n: bigint): number[] {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, n, true);
  return [...bytes];
}

function line(bytes: number[]): string {
  return `Program data: ${getBase64Decoder().decode(new Uint8Array(bytes))}`;
}

const deposited = (vault: string, mint: string, amount: bigint) =>
  line([...DEPOSITED, ...key(vault), ...key(mint), ...u64(amount)]);
const withdrawn = (vault: string, mint: string, amount: bigint, lamports: bigint) =>
  line([...WITHDRAWN, ...key(vault), ...key(OWNER), ...key(mint), ...u64(amount), ...u64(lamports)]);

function chainVault(over: Partial<VaultState> = {}): VaultState {
  return {
    ...demoVault(),
    address: VAULT,
    mints: { sol: SOL, usdc: USDC, jitoSol: null },
    price: 130,
    valueUsd: 11.7651,
    depositUsd: 11.7651,
    provider: "solana",
    ...over,
  };
}

/** A stand-in RPC: the vault's transactions newest first, as the RPC answers. */
function fakeRpc(txs: { signature: string; blockTime: number; logs: string[]; err?: unknown }[]) {
  const calls = { signatures: [] as (string | undefined)[], transactions: [] as string[], accounts: 0 };
  const rpc: DepositRpc = {
    getSignaturesForAddress: (_address, config) => ({
      send: async () => {
        calls.signatures.push(config.until as string | undefined);
        let newestFirst = [...txs].reverse();
        const stop = config.until ? newestFirst.findIndex((t) => t.signature === config.until) : -1;
        if (stop >= 0) newestFirst = newestFirst.slice(0, stop);
        const start = config.before ? newestFirst.findIndex((t) => t.signature === config.before) + 1 : 0;
        return newestFirst.slice(start, start + config.limit).map((t) => ({
          signature: t.signature,
          err: t.err ?? null,
          blockTime: BigInt(t.blockTime),
        }));
      },
    }),
    getTransaction: (signature) => ({
      send: async () => {
        calls.transactions.push(signature as string);
        const tx = txs.find((t) => t.signature === signature);
        return tx ? { meta: { err: tx.err ?? null, logMessages: tx.logs } } : null;
      },
    }),
    getAccountInfo: () => ({
      send: async () => {
        calls.accounts += 1;
        return { value: { data: { parsed: { info: { decimals: 6 } } } } };
      },
    }),
  };
  return { rpc, calls };
}

const T0 = Date.parse("2026-12-09T03:00:00.000Z") / 1000;

describe("deposits (since deposit)", () => {
  it("reads the vault's deposits and withdrawals from the program's events, and nothing else", () => {
    const logs = [
      ...call(PROGRAM, [
        "Program log: Instruction: Deposit",
        ...call(TOKEN, ["Program log: Instruction: Transfer"], 2),
        deposited(VAULT, SOL, 50_000_000n),
        deposited(OTHER_VAULT, USDC, 9_000_000n),
        line([...TIERS, ...key(VAULT), 0, 1, 2]),
        "Program data: not base64 !!",
      ]),
      ...call(PROGRAM, [withdrawn(VAULT, USDC, 1_000_000n, 2_039_280n)]),
      // Anyone can name the vault and log the same bytes from their own program: not counted.
      ...call(SPOOFER, [deposited(VAULT, USDC, 1_000_000_000_000n)]),
      ...call(PROGRAM, [...call(SPOOFER, [deposited(VAULT, USDC, 7n)], 2)]),
      deposited(VAULT, USDC, 8n),
    ];
    assert.deepEqual(flowsOf(logs, VAULT, PROGRAM, "2026-12-09T03:00:00.000Z"), [
      { at: "2026-12-09T03:00:00.000Z", mint: SOL, amount: 50_000_000n },
      { at: "2026-12-09T03:00:00.000Z", mint: USDC, amount: -1_000_000n },
      { at: "2026-12-09T03:00:00.000Z", mint: SOL, amount: -2_039_280n },
    ]);
  });

  it("values the flows at the pool price nearest each one, USDC as it is", () => {
    const flows: Flow[] = [
      { at: "2026-12-09T03:00:00.000Z", mint: SOL, amount: 50_000_000n },
      { at: "2026-12-09T03:00:00.000Z", mint: USDC, amount: 5_000_000n },
      { at: "2026-12-09T05:00:00.000Z", mint: USDC, amount: -1_000_000n },
    ];
    const snapshots = [
      { readAt: "2026-12-09T03:02:00.000Z", price: 134 },
      { readAt: "2026-12-09T09:00:00.000Z", price: 128 },
    ];
    const decimals = (mint: string) => (mint === SOL ? 9 : 6);
    const value = depositValueOf(chainVault(), flows, decimals, snapshots, 11.7395);
    assert.equal(value.source, "chain");
    assert.ok(Math.abs(value.usd - (0.05 * 134 + 5 - 1)) < 1e-9);
    assert.equal(priceNear("2026-12-09T03:00:00.000Z", [], 130), 130);
  });

  it("falls back to the first meeting's value, then to the value now, and keeps the demo's own figure", () => {
    const vault = chainVault();
    const noDecimals = () => null;
    const unknownMint: Flow[] = [{ at: "2026-12-09T03:00:00.000Z", mint: USDC, amount: 1n }];
    assert.deepEqual(depositValueOf(vault, null, noDecimals, [], 11.7395), { usd: 11.7395, source: "first-meeting" });
    assert.deepEqual(depositValueOf(vault, unknownMint, noDecimals, [], 11.7395), {
      usd: 11.7395,
      source: "first-meeting",
    });
    assert.deepEqual(depositValueOf(vault, [], noDecimals, [], null), { usd: 11.7651, source: "current-value" });
    assert.deepEqual(depositValueOf(demoVault(), null, noDecimals, [], 900), { usd: 1000, source: "demo" });
  });

  it("reads the vault's transactions oldest first, a pass at a time, and later only the new ones", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = Array.from({ length: DEPOSITS_PER_PASS + 2 }, (_, i) => ({
      signature: `sig${i}`,
      blockTime: T0 + i * 60,
      logs:
        i === 0
          ? call(PROGRAM, [deposited(VAULT, SOL, 50_000_000n), deposited(VAULT, USDC, 5_000_000n)])
          : ["Program log: Swap"],
      ...(i === 1 ? { err: { InstructionError: [0, "Custom"] } } : {}),
    }));
    const { rpc, calls } = fakeRpc(txs);
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, () => {});

    await deposits.refresh(VAULT);
    // More than a pass's worth: not done yet, and due again at once.
    assert.equal(deposits.flows(VAULT), null);
    assert.equal(calls.transactions.length, DEPOSITS_PER_PASS - 1);
    assert.ok(!calls.transactions.includes("sig1"));
    await deposits.refresh(VAULT);
    // One listing, read over two passes: the cursor moves only once it is all read.
    assert.deepEqual(calls.signatures, [undefined]);
    assert.equal(deposits.flows(VAULT)?.length, 2);
    assert.equal(deposits.decimals(USDC), 6);
    assert.equal(deposits.decimals(SOL), 9);
    assert.equal(calls.accounts, 1);

    // Within the minute: no read. After it: only what came since.
    txs.push({
      signature: "sigW",
      blockTime: T0 + 3600,
      logs: call(PROGRAM, [withdrawn(VAULT, USDC, 1_000_000n, 0n)]),
    });
    await deposits.refresh(VAULT);
    assert.equal(calls.signatures.length, 1);
    clock.advance(2);
    await deposits.refresh(VAULT);
    assert.equal(calls.signatures.at(-1), `sig${DEPOSITS_PER_PASS + 1}`);
    assert.deepEqual(calls.transactions.at(-1), "sigW");
    assert.equal(deposits.flows(VAULT)?.at(-1)?.amount, -1_000_000n);
  });

  it("lists every page back to the last read before reading, so a burst of transactions skips nothing", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = Array.from({ length: 1001 }, (_, i) => ({
      signature: `sig${i}`,
      blockTime: T0 + i,
      // The first deposit is the oldest: a single newest-1000 listing would miss it.
      logs: i === 0 ? call(PROGRAM, [deposited(VAULT, USDC, 5_000_000n)]) : ["Program log: Swap"],
    }));
    const { rpc, calls } = fakeRpc(txs);
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, () => {});
    for (let i = 0; i < 30 && deposits.flows(VAULT) === null; i += 1) await deposits.refresh(VAULT);
    assert.deepEqual(deposits.flows(VAULT), [
      { at: new Date(T0 * 1000).toISOString(), mint: USDC, amount: 5_000_000n },
    ]);
    assert.equal(calls.signatures.length, 2);
    assert.equal(calls.transactions.length, 1001);
  });

  it("does not read a vault with more transactions than the cap, and the page falls back", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = Array.from({ length: MAX_SIGNATURES + 1 }, (_, i) => ({
      signature: `sig${i}`,
      blockTime: T0 + i,
      logs: ["Program log: Swap"],
    }));
    const { rpc, calls } = fakeRpc(txs);
    const warnings: string[] = [];
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, (l) => warnings.push(l));
    await deposits.refresh(VAULT);
    clock.advance(5);
    await deposits.refresh(VAULT);
    assert.equal(deposits.flows(VAULT), null);
    assert.equal(calls.transactions.length, 0);
    assert.equal(calls.signatures.length, 3);
    assert.match(warnings[0] ?? "", /more than 2000 transactions/);
  });

  it("gives the vault page the deposit value and where it came from, not the value now", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const demo = new FakeData(clock);
    const { rpc } = fakeRpc([
      {
        signature: "sig0",
        blockTime: T0 - 600,
        logs: call(PROGRAM, [deposited(VAULT, SOL, 50_000_000n), deposited(VAULT, USDC, 5_000_000n)]),
      },
    ]);
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, () => {});
    const agent = new Agent({
      data: demo,
      stakePool: demo,
      program: new FakeProgram(clock, [chainVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [VAULT],
      deposits,
    });
    // Before the chain record is read, nor any meeting held: the value now, and it says so.
    const before = await agent.vaultView(VAULT);
    assert.equal(before.depositSource, "current-value");
    await deposits.refresh(VAULT);
    const view = await agent.vaultView(VAULT);
    assert.equal(view.depositSource, "chain");
    // 0.05 SOL at the pool price (no meeting yet) + 5 USDC.
    assert.ok(Math.abs(view.depositUsd - (0.05 * 130 + 5)) < 1e-9);
    assert.notEqual(view.depositUsd, view.valueUsd);

    const demoAgent = new Agent({
      data: demo,
      stakePool: demo,
      program: new FakeProgram(clock, [demoVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [DEMO_VAULT],
    });
    const demoView = await demoAgent.vaultView(DEMO_VAULT);
    assert.deepEqual([demoView.depositUsd, demoView.depositSource], [1000, "demo"]);
  });
});
