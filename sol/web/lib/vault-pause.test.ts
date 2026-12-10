import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BorshInstructionCoder } from "@anchor-lang/core";
import { idl } from "@familiar/sol-program";
import { PublicKey } from "@solana/web3.js";
import { requestLimitNote, requestReasonText } from "./goal.ts";
import {
  LOCAL_PAUSE_MS,
  landedAfterAll,
  PAUSED_LINE,
  pauseLine,
  pauseNoteFits,
  setPausedInstruction,
  shownPaused,
} from "./vault-pause.ts";

describe("pausing the council (DES-1027)", () => {
  const owner = new PublicKey("7CDaQ4zG2JTVkVSN3D1RpjVdmRzNnoGzWwXEYa3EHsz9");
  const vault = new PublicKey("2FFRBoJE3dDj5Y3JR4RWDaa4ZRp5VMDfqavLdXScpXkg");

  it("builds set_paused signed by the owner alone, on the vault, with the state asked for", () => {
    for (const paused of [true, false]) {
      const ix = setPausedInstruction(owner, vault, paused);
      const decoded = new BorshInstructionCoder(idl as never).decode(Buffer.from(ix.data));
      assert.equal(decoded?.name, "set_paused");
      assert.deepEqual(decoded?.data, { paused });
      assert.deepEqual(
        ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
        [
          [owner.toBase58(), true, false],
          [vault.toBase58(), false, true],
        ],
      );
    }
  });

  it("says what happens at each step, and why nothing moves alone while paused", () => {
    assert.equal(pauseLine(true, "signing"), "Pausing the council · confirm in Phantom…");
    assert.equal(pauseLine(false, "signing"), "Resuming the council · confirm in Phantom…");
    assert.equal(pauseLine(true, "done"), PAUSED_LINE);
    assert.match(PAUSED_LINE, /waits for your signature/);
    assert.match(pauseLine(false, "done"), /resumed/);
    assert.match(pauseLine(true, "no-wallet"), /Connect the vault owner’s Phantom wallet to pause/);
    assert.match(pauseLine(false, "not-owner"), /Only the vault’s owner can resume/);
    assert.equal(
      pauseLine(true, "failed", "familiar_vault · OwnerOnly"),
      "The council didn’t pause: familiar_vault · OwnerOnly",
    );
  });

  it("names a move held by the pause, not the program's error name", () => {
    assert.equal(requestReasonText("AgentPaused"), "The council is paused — needs your signature");
    assert.equal(requestReasonText("AgentPaused", true), "The council is paused — needs your approval");
    assert.equal(
      requestLimitNote({ reason: "AgentPaused", sizeUsd: 40, limitUsd: 100 }, (n) => `$${n}`),
      "Size $40 · while the council is paused every move waits for you, whatever the tier",
    );
  });

  it("keeps a landed line only while the vault is in that state (another tab may undo it)", () => {
    assert.equal(pauseNoteFits({ next: true, step: "done" }, true), true);
    assert.equal(pauseNoteFits({ next: true, step: "done" }, false), false);
    assert.equal(pauseNoteFits({ next: false, step: "done" }, true), false);
    assert.equal(pauseNoteFits({ next: true, step: "failed" }, false), true);
    assert.equal(pauseNoteFits({ next: true, step: "failed" }, true), false);
    assert.equal(pauseNoteFits({ next: false, step: "failed" }, false), false);
    assert.equal(pauseNoteFits({ next: true, step: "signing" }, true), true);
  });

  it("holds a landed pause over the agent's read for a minute at most", () => {
    const at = 1_000_000;
    assert.equal(shownPaused(false, { paused: true, at }, at + 5_000), true);
    assert.equal(shownPaused(false, { paused: true, at }, at + LOCAL_PAUSE_MS), false);
    assert.equal(shownPaused(true, { paused: false, at }, at + 1), false);
    assert.equal(shownPaused(true, null, at), true);
  });

  it("after a lost confirmation, says it landed only when the vault shows it", async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    const reads = (values: (boolean | null | Error)[]) => {
      let i = 0;
      return async () => {
        const v = values[i++] ?? null;
        if (v instanceof Error) throw v;
        return v;
      };
    };
    assert.equal(await landedAfterAll(reads([true]), true, wait), true);
    assert.equal(await landedAfterAll(reads([false, new Error("rpc"), true]), true, wait), true);
    assert.equal(await landedAfterAll(reads([false, false, false, true]), true, wait), false);
    assert.equal(await landedAfterAll(reads([null, null, null]), false, wait), false);
    assert.deepEqual(waits.slice(0, 2), [3_000, 3_000]);
    assert.match(pauseLine(true, "checking"), /sent, but its confirmation didn’t come back · checking the vault/);
  });
});
