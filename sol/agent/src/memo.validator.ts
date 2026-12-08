/**
 * End-to-end on a local solana-test-validator (never devnet): the council's Memo log lands as real Memo transactions.
 *
 *   pnpm -C sol/agent test:validator
 *
 * Starts its own validator on this worktree's ports (RPC 8931, ws 8932, faucet 9931, gossip 8031, dynamic 8300-8330)
 * with a fresh ledger in sol/agent/test-ledger, makes a throwaway in-memory key, airdrops it local SOL and runs:
 *   meeting 1: the range moves and a Tier goes up (rebalance 1 -> 2), each logged as a Memo
 *   meeting 2: a loss over 1% drops LP one step (2 -> 1), logged as a Memo
 * Then it reads every Memo back from the validator. The vault program and data are the in-memory fakes here; only the
 * Memo log is on-chain (chain.validator.ts runs the council on the real vault program).
 *
 * Set EVIDENCE_FILE to write the meetings, tier changes and Explorer links as JSON.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSolanaRpc, generateKeyPairSigner, type KeyPairSigner, lamports, type Signature } from "@solana/kit";
import { Agent } from "./app.ts";
import { DEMO_VAULT, demoModel, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { kitMemoWriter, MEMO_PROGRAM } from "./solana.ts";
import type { ScoredResult } from "./types.ts";

const RPC_PORT = 8931;
const HTTP = `http://127.0.0.1:${RPC_PORT}`;
const WS = `ws://127.0.0.1:${RPC_PORT + 1}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const ledger = path.resolve(here, "../test-ledger");
const bin = path.join(homedir(), ".local/share/solana/install/active_release/bin");

let validator: ChildProcess | null = null;
const rpc = createSolanaRpc(HTTP);

async function waitFor<T>(what: string, fn: () => Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value !== null) return value;
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe("Memo log on a local validator", { timeout: 180_000 }, () => {
  let signer: KeyPairSigner;

  before(async () => {
    validator = spawn(
      path.join(bin, "solana-test-validator"),
      [
        "--ledger",
        ledger,
        "--reset",
        "--quiet",
        "--rpc-port",
        String(RPC_PORT),
        "--faucet-port",
        "9931",
        "--gossip-port",
        "8031",
        "--dynamic-port-range",
        "8300-8330",
      ],
      { stdio: "ignore" },
    );
    await waitFor("the validator", async () => ((await rpc.getHealth().send()) === "ok" ? true : null));
    signer = await generateKeyPairSigner();
    const airdrop = await rpc.requestAirdrop(signer.address, lamports(2_000_000_000n)).send();
    await waitFor("the airdrop", async () => {
      const { value } = await rpc.getSignatureStatuses([airdrop]).send();
      return value[0]?.confirmationStatus === "confirmed" || value[0]?.confirmationStatus === "finalized" ? true : null;
    });
  });

  after(() => {
    validator?.kill("SIGTERM");
  });

  it("logs one meeting with a move, one Tier up and one Tier down as Memo transactions", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const data = new FakeData(clock);
    const program = new FakeProgram(clock);
    const agent = new Agent({
      data,
      stakePool: data,
      program,
      model: demoModel(),
      memoWriter: kitMemoWriter({ rpc: { http: HTTP, ws: WS }, signer }),
      cluster: { custom: HTTP },
      clock,
      vaults: [DEMO_VAULT],
    });
    agent.store.hedge(DEMO_VAULT).shortSol = 0.78;
    const result = (job: ScoredResult["job"], vsBaseline: number, i: number): ScoredResult => ({
      vault: DEMO_VAULT,
      meeting: `earlier-${job}-${i}`,
      job,
      vsBaseline,
      source: "devnet",
      at: `2026-12-08T0${i}:30:00.000Z`,
    });
    // Rebalance: 4 of the last 5 beat "no swap" -> Tier 1 to 2 (cap 2).
    data.scoredQueue = [0.001, 0.0021, -0.0004, 0.0007, 0.0012].map((v, i) => result("rebalance", v, i));

    const first = await agent.council.meet(DEMO_VAULT, { reason: "outside", detail: "open interest +24% in 1h" });
    assert.equal(first.decisions.find((d) => d.job === "lp")?.outcome.status, "executed");
    assert.deepEqual(
      first.tierChanges.map((c) => [c.job, c.from, c.to, c.by]),
      [["rebalance", 1, 2, "results"]],
    );

    // LP: the move lost 1.32% against keeping the range -> Tier 2 to 1 at once.
    clock.advance(60);
    data.scoredQueue.push({ ...result("lp", -0.0132, 6), meeting: first.id, at: "2026-12-08T13:30:00.000Z" });
    data.hedge = { ...data.hedge, justMoved: false, shortSol: 0.88 };
    // The only candidate left is the range the vault now has: no move.
    data.candidates = data.candidates.filter((c) => c.id === "hold" || c.id === "price");
    const second = await agent.council.meet(DEMO_VAULT, { reason: "scheduled", detail: "hourly" });
    assert.deepEqual(
      second.tierChanges.map((c) => [c.job, c.from, c.to, c.by]),
      [["lp", 2, 1, "results"]],
    );
    assert.equal(second.decisions.find((d) => d.job === "lp")?.choice.kind, "hold");
    assert.equal(second.decisions.find((d) => d.job === "lst")?.choice.kind, "hold", "the idle SOL is already staked");

    // Every entry went on-chain: meeting 1, its tier change, meeting 2, its tier change.
    const entries = agent.memo.entries;
    assert.deepEqual(
      entries.map((e) => [e.seq, e.kind]),
      [
        [1, "tier"],
        [2, "meeting"],
        [3, "tier"],
        [4, "meeting"],
      ],
    );
    for (const entry of entries) {
      assert.ok(entry.signature, `memo #${entry.seq} has a signature`);
      const tx = await rpc
        .getTransaction(entry.signature as Signature, {
          commitment: "confirmed",
          encoding: "json",
          maxSupportedTransactionVersion: 0,
        })
        .send();
      assert.ok(tx, `memo #${entry.seq} is on the validator`);
      assert.equal(tx.meta?.err, null);
      const logs = tx.meta?.logMessages ?? [];
      assert.ok(
        logs.some((l) => l.includes(MEMO_PROGRAM)),
        "the Memo program ran",
      );
      const memoLog = logs.find((l) => l.includes("Memo (len"));
      assert.ok(memoLog?.includes(`familiar/1 ${entry.kind} #${entry.seq} ${entry.hash}`), memoLog);
      assert.match(entry.explorer ?? "", /^https:\/\/explorer\.solana\.com\/tx\/.+cluster=custom&customUrl=/);
    }

    if (process.env.EVIDENCE_FILE) {
      writeFileSync(
        process.env.EVIDENCE_FILE,
        `${JSON.stringify(
          {
            validator: HTTP,
            memoProgram: MEMO_PROGRAM,
            meetings: [first, second].map((m) => ({
              id: m.id,
              wake: m.wake,
              decisions: m.decisions.map((d) => ({
                job: d.job,
                tier: d.tier,
                choice: d.choice,
                outcome: d.outcome,
                sizeUsd: d.sizeUsd,
                limitUsd: d.limitUsd,
              })),
              tierChanges: m.tierChanges.map((c) => ({
                job: c.job,
                from: c.from,
                to: c.to,
                by: c.by,
                reason: c.reason,
                memo: c.memo,
              })),
              turns: m.turns.map((t) => `${t.agent}${t.job ? `/${t.job}` : ""}: ${t.text}`),
              memo: m.memo,
            })),
            memos: entries.map((e) => ({
              seq: e.seq,
              kind: e.kind,
              text: e.text,
              signature: e.signature,
              explorer: e.explorer,
            })),
          },
          null,
          2,
        )}\n`,
      );
    }
  });
});
