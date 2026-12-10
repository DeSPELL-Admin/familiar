import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BorshInstructionCoder } from "@anchor-lang/core";
import { idl } from "@familiar/sol-program";
import { PublicKey } from "@solana/web3.js";
import { requestLimitNote, requestReasonText } from "./goal.ts";
import { PAUSED_LINE, pauseLine, setPausedInstruction } from "./vault-pause.ts";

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
});
