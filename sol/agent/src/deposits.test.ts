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
  MAX_LISTED,
  MAX_SIGNATURES,
  snapshotNear,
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
    assert.equal(snapshotNear("2026-12-09T03:00:00.000Z", []), null);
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
    // More than a pass's worth: not done yet, and due again in a few seconds (not on the very next page load). The
    // failed transaction is not kept to read, so the pass reads a full DEPOSITS_PER_PASS of the others.
    assert.equal(deposits.flows(VAULT), null);
    assert.equal(deposits.through(VAULT), null);
    assert.equal(calls.transactions.length, DEPOSITS_PER_PASS);
    assert.ok(!calls.transactions.includes("sig1"));
    await deposits.refresh(VAULT);
    assert.equal(calls.transactions.length, DEPOSITS_PER_PASS);
    clock.advance(0.1);
    await deposits.refresh(VAULT);
    // One listing, read over two passes: the cursor moves only once it is all read.
    assert.deepEqual(calls.signatures, [undefined]);
    assert.equal(deposits.flows(VAULT)?.length, 2);
    // Complete through the listing, taken at the first pass (not the second, which listed nothing).
    assert.equal(deposits.through(VAULT), "2026-12-09T03:00:00.000Z");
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
    assert.equal(deposits.through(VAULT), "2026-12-09T03:02:06.000Z");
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
    for (let i = 0; i < 30 && deposits.flows(VAULT) === null; i += 1) {
      await deposits.refresh(VAULT);
      clock.advance(0.1);
    }
    assert.deepEqual(deposits.flows(VAULT), [
      { at: new Date(T0 * 1000).toISOString(), mint: USDC, amount: 5_000_000n },
    ]);
    assert.equal(calls.signatures.length, 2);
    assert.equal(calls.transactions.length, 1001);
  });

  it("does not read past the cap, tries again an hour later, and failed transactions do not count", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = Array.from({ length: MAX_SIGNATURES + 1 }, (_, i) => ({
      signature: `sig${i}`,
      blockTime: T0 + i,
      logs: ["Program log: Swap"],
      // Failed ones are not read, so they do not count toward the cap.
      ...(i < 1000 ? { err: { InstructionError: [0, "Custom"] } } : {}),
    }));
    const { rpc, calls } = fakeRpc(txs);
    const warnings: string[] = [];
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, (l) => warnings.push(l));
    // 4001 that count: under the cap, read.
    for (let i = 0; i < 200 && deposits.flows(VAULT) === null; i += 1) {
      await deposits.refresh(VAULT);
      clock.advance(0.1);
    }
    assert.deepEqual(deposits.flows(VAULT), []);
    assert.equal(warnings.length, 0);

    // Then a burst of more than the cap: not read, the page falls back, and the listing waits an hour.
    clock.advance(2);
    const from = txs.length;
    for (let i = 0; i <= MAX_SIGNATURES; i += 1) {
      txs.push({ signature: `spam${i}`, blockTime: T0 + from + i, logs: ["Program log: Swap"] });
    }
    const listings = calls.signatures.length;
    const reads = calls.transactions.length;
    await deposits.refresh(VAULT);
    assert.equal(deposits.flows(VAULT), null);
    assert.equal(calls.transactions.length, reads);
    assert.match(
      warnings[0] ?? "",
      /more than 5000 new transactions \(or 20000 with failed ones\), not read; again in an hour/,
    );
    clock.advance(30);
    await deposits.refresh(VAULT);
    assert.equal(calls.signatures.length, listings + 6);
    clock.advance(31);
    await deposits.refresh(VAULT);
    assert.equal(calls.signatures.length, listings + 12);
  });

  it("stops listing past the hard cap even when every transaction failed", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = Array.from({ length: MAX_LISTED + 1 }, (_, i) => ({
      signature: `fail${i}`,
      blockTime: T0 + i,
      logs: [],
      err: { InstructionError: [0, "Custom"] },
    }));
    const { rpc, calls } = fakeRpc(txs);
    const warnings: string[] = [];
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, (l) => warnings.push(l));
    await deposits.refresh(VAULT);
    assert.equal(deposits.flows(VAULT), null);
    assert.equal(calls.signatures.length, Math.ceil((MAX_LISTED + 1) / 1000));
    assert.equal(calls.transactions.length, 0);
    assert.match(warnings[0] ?? "", /not read; again in an hour/);
  });

  it("keeps what a failed pass read, reads a transaction a node did not have yet again, and waits a minute", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const txs = [
      { signature: "sig0", blockTime: T0, logs: call(PROGRAM, [deposited(VAULT, USDC, 5_000_000n)]) },
      { signature: "sig1", blockTime: T0 + 60, logs: call(PROGRAM, [deposited(VAULT, SOL, 50_000_000n)]) },
    ];
    const { rpc, calls } = fakeRpc(txs);
    let lagging = true;
    const getTransaction = rpc.getTransaction;
    rpc.getTransaction = (signature, config) =>
      signature === ("sig1" as never) && lagging ? { send: async () => null } : getTransaction(signature, config);
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, () => {});
    await deposits.refresh(VAULT);
    assert.equal(deposits.flows(VAULT), null);
    lagging = false;
    await deposits.refresh(VAULT);
    assert.equal(calls.signatures.length, 1);
    clock.advance(1);
    await deposits.refresh(VAULT);
    // sig0 was kept and not read again; sig1 was.
    assert.deepEqual(calls.transactions, ["sig0", "sig1"]);
    assert.deepEqual(
      deposits.flows(VAULT)?.map((f) => f.mint),
      [USDC, SOL],
    );
    assert.equal(calls.signatures.length, 1);
  });

  it("tries a mint's decimals again until it reads them", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const { rpc, calls } = fakeRpc([
      { signature: "sig0", blockTime: T0, logs: call(PROGRAM, [deposited(VAULT, USDC, 5_000_000n)]) },
    ]);
    const getAccountInfo = rpc.getAccountInfo;
    let missing = true;
    rpc.getAccountInfo = (address, config) =>
      missing ? { send: async () => ({ value: null }) } : getAccountInfo(address, config);
    const deposits = new ChainDeposits(rpc, PROGRAM, clock, () => {});
    await deposits.refresh(VAULT);
    assert.equal(deposits.decimals(USDC), null);
    missing = false;
    clock.advance(1);
    await deposits.refresh(VAULT);
    assert.equal(deposits.decimals(USDC), 6);
    assert.equal(calls.accounts, 1);
  });

  it("skips an empty first meeting for the fallback, as the Track record's start does", async () => {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const demo = new FakeData(clock);
    const agent = new Agent({
      data: demo,
      stakePool: demo,
      program: new FakeProgram(clock, [chainVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [VAULT],
    });
    const empty = { ...chainVault(), valueUsd: 0, readAt: "2026-12-09T02:00:00.000Z" };
    const funded = { ...chainVault(), valueUsd: 11.7395, readAt: "2026-12-09T02:10:00.000Z" };
    // Two meetings held, then their snapshots set: an empty vault first (made before the deposit), then funded.
    for (const state of [empty, funded]) {
      const record = await agent.council.meet(VAULT, { reason: "owner", detail: "test" });
      const stored = agent.store.meeting(record.id);
      if (stored) stored.state = state;
    }
    const view = await agent.vaultView(VAULT);
    assert.deepEqual([view.depositUsd, view.depositSource], [11.7395, "first-meeting"]);
    assert.equal(depositValueOf(chainVault(), null, () => null, [], 0).source, "current-value");
  });

  it("falls back when more was taken out than put in, and skips flows that move nothing", () => {
    const decimals = (mint: string) => (mint === SOL ? 9 : 6);
    const out: Flow[] = [
      { at: "2026-12-09T03:00:00.000Z", mint: USDC, amount: 10_000_000n },
      { at: "2026-12-09T05:00:00.000Z", mint: USDC, amount: -12_000_000n },
    ];
    assert.deepEqual(depositValueOf(chainVault(), out, decimals, [], 10.2), { usd: 10.2, source: "first-meeting" });
    const logs = call(PROGRAM, [
      deposited(VAULT, USDC, 0n),
      withdrawn(VAULT, "PositionMint1111111111111111111111111111111", 0n, 5_000n),
    ]);
    assert.deepEqual(
      flowsOf(logs, VAULT, PROGRAM, "2026-12-09T03:00:00.000Z").map((f) => [f.mint, f.amount]),
      [[SOL, -5_000n]],
    );
    // A program's own log text that reads like the end of a call does not end it.
    const tricky = call(PROGRAM, ["Program log: success", deposited(VAULT, USDC, 3n)]);
    assert.equal(flowsOf(tricky, VAULT, PROGRAM, "2026-12-09T03:00:00.000Z").length, 1);
  });

  it("values JitoSOL at the rate the nearest snapshot held", () => {
    const vault = chainVault({
      mints: { sol: SOL, usdc: USDC, jitoSol: "JitoSo1Mint11111111111111111111111111111111" },
    });
    const flows: Flow[] = [
      { at: "2026-12-09T03:00:00.000Z", mint: "JitoSo1Mint11111111111111111111111111111111", amount: 1_000_000_000n },
    ];
    const snapshots = [{ readAt: "2026-12-09T03:01:00.000Z", price: 100, holdings: { jitoSol: 2, jitoSolInSol: 2.5 } }];
    assert.deepEqual(
      depositValueOf(vault, flows, () => 9, snapshots, null),
      { usd: 125, source: "chain" },
    );
    // None held then or now: it cannot be valued, so the page falls back.
    assert.equal(
      depositValueOf(vault, flows, () => 9, [{ readAt: snapshots[0]?.readAt ?? "", price: 100 }], 7).source,
      "first-meeting",
    );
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

  /**
   * A devnet vault with the deposit record, read through the agent as the page does (DES-1031): the record listed at
   * 03:00:00, the page read at 03:00:20, the record listed again at 03:01:00 and the page read at 03:01:01. `at(s)`
   * sets the clock `s` seconds after 03:00:00; a read lists again only a minute after the last listing.
   */
  async function recordSetup() {
    const clock = fixedClock("2026-12-09T03:00:00.000Z");
    const demo = new FakeData(clock);
    const txs = [
      {
        signature: "sig0",
        blockTime: T0 - 600,
        logs: call(PROGRAM, [deposited(VAULT, SOL, 50_000_000n), deposited(VAULT, USDC, 5_000_000n)]),
      },
    ];
    const deposits = new ChainDeposits(fakeRpc(txs).rpc, PROGRAM, clock, () => {});
    const program = new FakeProgram(clock, [chainVault()]);
    const agent = new Agent({
      data: demo,
      stakePool: demo,
      program,
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [VAULT],
      deposits,
    });
    const vault = program.vaults.get(VAULT);
    assert.ok(vault);
    const gain = (v: { gainValueUsd?: number | null; depositUsd: number }) => {
      assert.equal(typeof v.gainValueUsd, "number", "the gain line is shown");
      return (v.gainValueUsd ?? 0) - v.depositUsd;
    };
    const at = (s: number) => clock.set(new Date((T0 + s) * 1000).toISOString());
    await deposits.refresh(VAULT);
    at(20);
    await agent.vaultView(VAULT);
    at(60);
    await deposits.refresh(VAULT);
    at(61);
    const settled = await agent.vaultView(VAULT);
    // 0.05 SOL at 130 + 5 USDC put in, 11.7651 now.
    assert.equal(settled.depositSource, "chain");
    assert.equal(settled.gainValueUsd, 11.7651);
    const before = gain(settled);
    assert.ok(Math.abs(before - (11.7651 - 11.5)) < 1e-9);
    const add = (blockSec: number, usdc: bigint) =>
      txs.push({
        signature: `sig${txs.length}`,
        blockTime: T0 + blockSec,
        logs: call(PROGRAM, [deposited(VAULT, USDC, usdc)]),
      });
    return { at, txs, deposits, agent, vault, gain, before, add };
  }

  it("does not count an add the record has not read yet as a gain (DES-1031)", async () => {
    const { at, deposits, agent, vault, gain, before, add } = await recordSetup();
    // The owner adds 20 USDC at 03:01:10: the vault read sees it at once, the record only at its next listing.
    at(70);
    vault.valueUsd += 20;
    add(70, 20_000_000n);
    at(75);
    const added = await agent.vaultView(VAULT);
    assert.equal(added.valueUsd, 31.7651);
    assert.equal(added.gainValueUsd, 11.7651);
    assert.ok(Math.abs(gain(added) - before) < 1e-9);

    // The page reads at 03:01:30, the record lists the add at 03:02:00: that read holds the add and the deposit counts it.
    at(90);
    await agent.vaultView(VAULT);
    at(120);
    await deposits.refresh(VAULT);
    at(121);
    const read = await agent.vaultView(VAULT);
    assert.equal(read.gainValueUsd, read.valueUsd);
    assert.ok(Math.abs(read.depositUsd - (0.05 * 130 + 25)) < 1e-9);
    assert.ok(Math.abs(gain(read) - before) < 1e-9);
  });

  it("does not count an add the record listed after the read it pairs with as a loss (DES-1031)", async () => {
    const { at, deposits, agent, vault, gain, before, add } = await recordSetup();
    // 20 USDC added at 03:01:30, and no vault read until the record has listed it: the reads it covers are from before.
    at(90);
    vault.valueUsd += 20;
    add(90, 20_000_000n);
    at(120);
    await deposits.refresh(VAULT);
    at(121);
    const view = await agent.vaultView(VAULT);
    assert.equal(view.valueUsd, 31.7651);
    // Paired with the read from before the add, the deposit is the one that read held: not 20 short.
    assert.equal(view.gainValueUsd, 11.7651);
    assert.ok(Math.abs(view.depositUsd - (0.05 * 130 + 5)) < 1e-9);
    assert.ok(Math.abs(gain(view) - before) < 1e-9);
  });

  for (const { block, held } of [
    { block: 90, held: false },
    { block: 92, held: true },
  ]) {
    it(`does not pair with a read seconds from an add, ${held ? "held" : "not held"} by it (DES-1031)`, async () => {
      const { at, deposits, agent, vault, gain, before, add } = await recordSetup();
      // A read at 03:01:30.4 and an add whose block says 03:01:30 or 03:01:32: the clocks cannot tell which came first.
      at(90.4);
      if (held) vault.valueUsd += 20;
      await agent.vaultView(VAULT);
      if (!held) vault.valueUsd += 20;
      add(block, 20_000_000n);
      at(121);
      await deposits.refresh(VAULT);
      at(122);
      const view = await agent.vaultView(VAULT);
      assert.equal(view.gainValueUsd, 11.7651);
      assert.ok(Math.abs(gain(view) - before) < 1e-9, `${gain(view)}`);
    });
  }

  it("hides the gain after the page was closed, until a fresh read is paired, and never guesses (DES-1031)", async () => {
    const { at, deposits, agent, vault, gain, add } = await recordSetup();
    // An hour later the page opens again: the vault is worth less, and an add of 20 the record has not listed is in it.
    at(3661);
    vault.valueUsd = 10.9 + 20;
    add(3661, 20_000_000n);
    at(3670);
    const reopened = await agent.vaultView(VAULT);
    assert.equal(reopened.gainValueUsd, null);
    // The listing that page load started in the background ends long before the next minute; here, wait for it (a
    // refresh while one runs joins it and starts none).
    await deposits.refresh(VAULT);
    // The page reads every 30 s; once the record lists past a read, that read is paired.
    at(3700);
    await agent.vaultView(VAULT);
    at(3730);
    await deposits.refresh(VAULT);
    at(3731);
    const view = await agent.vaultView(VAULT);
    assert.equal(view.gainValueUsd, 30.9);
    assert.ok(Math.abs(gain(view) - (30.9 - 31.5)) < 1e-9, `${gain(view)}`);
  });

  it("keeps reads spaced, so a page read every 2 s pairs with one 10 to 20 s before the listing (DES-1031)", async () => {
    const { at, deposits, agent, vault } = await recordSetup();
    // The price drifts, so each read is worth 11 + s/100: which read was paired shows in the value.
    for (let s = 62; s <= 120; s += 2) {
      at(s);
      vault.valueUsd = 11 + s / 100;
      await agent.vaultView(VAULT);
    }
    await deposits.refresh(VAULT);
    at(122);
    const view = await agent.vaultView(VAULT);
    const paired = view.gainValueUsd ?? 0;
    assert.ok(paired >= 11 + 100 / 100 && paired <= 11 + 110 / 100, `${paired}`);
  });

  it("measures a vault emptied by a withdrawal at 0, not at an older read's value (DES-1031)", async () => {
    const { at, txs, deposits, agent, vault, gain } = await recordSetup();
    // Everything taken out at 03:01:10, at a small loss: 0.05 SOL and 4.8 USDC back, so 0.20 USD net stays put in.
    at(70);
    Object.assign(vault, {
      valueUsd: 0,
      holdings: { ...vault.holdings, lpSol: 0, idleSol: 0, jitoSolInSol: 0, usdc: 0 },
    });
    txs.push({
      signature: "sig1",
      blockTime: T0 + 70,
      logs: call(PROGRAM, [withdrawn(VAULT, USDC, 4_800_000n, 50_000_000n)]),
    });
    at(90);
    await agent.vaultView(VAULT);
    at(120);
    await deposits.refresh(VAULT);
    at(121);
    const view = await agent.vaultView(VAULT);
    assert.equal(view.valueUsd, 0);
    assert.equal(view.gainValueUsd, 0);
    assert.equal(view.depositSource, "chain");
    assert.ok(Math.abs(gain(view) + 0.2) < 1e-9, `${gain(view)}`);
  });
});
