import type { MemoRef } from "./api-types.ts";
import { fmt } from "./format.ts";
import { allowedPrograms, type Ceilings, ceilingLine, type JobSwitches } from "./jobs.ts";
import { hasSol, type PoolOption } from "./pools.ts";
import { DEVNET_STAKE_POOL } from "./vault-tx.ts";

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

import type { PriceRange } from "./range.ts";

/**
 * Making a vault takes two Phantom signatures:
 * 1. Create vault: the vault program records its rules (allowed programs, owner-only withdrawals, tier caps per job)
 *    and, with the LST job on, the stake pool idle SOL may go into.
 * 2. Deposit and open position: the tokens go in and the position NFT is held by the vault PDA, not by us.
 */

export interface VaultDraft {
  pool: PoolOption;
  range: PriceRange;
  amounts: [number, number];
  ceilings: Ceilings;
  switches: JobSwitches;
  /** Max slippage, percent. */
  slippagePct: number;
}

export type SignStepKind = "create" | "deposit";

export interface SignStep {
  kind: SignStepKind;
  /** On the step chip ("Create vault"). */
  chip: string;
  /** In the Phantom window ("Deposit and open position"). */
  title: string;
  /** What the Phantom window lists, as label and value. */
  rows: [string, string][];
}

export function signSteps(d: VaultDraft): SignStep[] {
  const { pool } = d;
  return [
    {
      kind: "create",
      chip: "Create vault",
      title: "Create vault",
      rows: [
        ["Allowed programs", allowedPrograms(pool, d.switches)],
        ["Funds leave to", "owner only"],
        ["Tier caps per job", ceilingLine(pool, d.ceilings, d.switches)],
        ["Width change needs", "owner signature"],
        ...(hasSol(pool) && d.switches.lst && d.ceilings.lst > 0
          ? ([["Stake pool", `test JitoSOL · ${short(DEVNET_STAKE_POOL.stakePool.toBase58())}`]] as [string, string][])
          : []),
      ],
    },
    {
      kind: "deposit",
      chip: "Deposit",
      title: "Deposit and open position",
      rows: [
        [pool.token0, fmt(d.amounts[0], pool.amountDecimals)],
        [pool.token1, fmt(d.amounts[1], 2)],
        ["Position NFT", "held by vault PDA"],
        ["Max slippage", `${d.slippagePct}%`],
      ],
    },
  ];
}

/** A signed step: the devnet transaction, or null while signing is simulated. */
export interface StepResult {
  signature: string | null;
}

export interface CreatedVault {
  /** The vault program account (PDA) in full, for its screen (/vaults/<address>); null while simulated. */
  address: string | null;
  /** The vault program account (PDA), shortened for display. */
  vaultAccount: string;
  positionNft: string;
  /** Explorer link of the deposit transaction; null while simulated. */
  explorerUrl: string | null;
  /** The vault's first Memo log entry (the agent API's MemoRef, without the record hash the agent adds). */
  memo: Pick<MemoRef, "seq" | "signature" | "explorer">;
}

/**
 * Signs the steps one at a time. `confirm` shows the step in Phantom and resolves false when the owner rejects it;
 * a rejected step stops the run, and the next run starts from the first unsigned step.
 */
export interface VaultClient {
  /** True when signing is simulated (no program on this cluster, or no agent key): the app's window, nothing sent. */
  simulated: boolean;
  signStep(step: SignStep, draft: VaultDraft): Promise<StepResult | "rejected">;
  created(draft: VaultDraft): CreatedVault;
}

/**
 * The client used until the vault program (sol/program) is on devnet: it asks for each step in a Phantom-style window
 * and sends nothing. The account names are the plan's (SPEC).
 */
export function createSimulatedVaultClient(confirm: (step: SignStep) => Promise<boolean>): VaultClient {
  return {
    simulated: true,
    async signStep(step) {
      return (await confirm(step)) ? { signature: null } : "rejected";
    },
    created() {
      return {
        address: null,
        vaultAccount: "FamV…a1Ks",
        positionNft: "9Pq…x2",
        explorerUrl: null,
        memo: { seq: 1, signature: null, explorer: null },
      };
    },
  };
}

/**
 * Runs the steps from `done` on; stops at the first rejection. Returns how many steps are now signed.
 * A step already signed is never asked again.
 */
export async function runSteps(
  client: VaultClient,
  steps: readonly SignStep[],
  draft: VaultDraft,
  done: number,
  onSigned: (n: number) => void,
): Promise<number> {
  let n = done;
  while (n < steps.length) {
    const step = steps[n];
    if (!step) break;
    const r = await client.signStep(step, draft);
    if (r === "rejected") break;
    n += 1;
    onSigned(n);
  }
  return n;
}
