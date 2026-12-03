import type { ChainKey, Hex } from "@familiar/shared";
import type { Amounts } from "./deposit.ts";
import { type PoolOption, type PresetId, presetById } from "./pools.ts";
import type { PriceRange } from "./range.ts";

/** Everything the user chose in the new-vault chat. */
export interface VaultDraft {
  pool: PoolOption;
  range: PriceRange;
  amounts: Amounts;
  preset: PresetId;
  /** Max slippage as a fraction (0.005 = 0.5%). */
  slippage: number;
  owner: Hex;
}

export type SignStepKind = "associate" | "approve" | "deposit";

/** One MetaMask confirmation in the sign card. */
export interface SignStep {
  kind: SignStepKind;
  /** Short label on the step chip. */
  label: string;
  /** Rows shown before the user confirms. */
  rows: [string, string][];
}

export interface StepResult {
  txHash: Hex;
}

/** The user's agent wallet, registered as an ERC-8004 identity on both chains (DES-826 · DES-831). */
export interface AgentIdentity {
  address: Hex;
  agentId: number;
  registrations: { chain: ChainKey; txHash: Hex }[];
}

export interface CreatedVault {
  id: string;
  vault: Hex;
  chain: ChainKey;
  depositTx: Hex;
  agent: AgentIdentity;
}

/**
 * Creates a vault from a draft. The real client sends the transactions through the user's wallet (DES-816 · DES-817)
 * and asks the server to register the agent wallet (DES-826 · DES-831). `simulated` tells the UI to say so.
 */
export interface VaultClient {
  readonly simulated: boolean;
  steps(draft: VaultDraft): SignStep[];
  /** Sends one step. Rejects with WalletRejectedError when the user rejects it in the wallet. */
  runStep(draft: VaultDraft, step: SignStep): Promise<StepResult>;
  /** Called after the last step: reads the new vault and registers the agent wallet. */
  finish(draft: VaultDraft, results: StepResult[]): Promise<CreatedVault>;
}

export class WalletRejectedError extends Error {
  constructor() {
    super("Rejected in wallet");
    this.name = "WalletRejectedError";
  }
}

function fmt(n: number, d: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** Sign steps for a draft. Hedera accounts must associate the vault share token before they can receive it. */
export function signSteps(draft: VaultDraft): SignStep[] {
  const { pool, amounts } = draft;
  const steps: SignStep[] = [];
  if (pool.chain === "hedera-testnet") {
    steps.push({
      kind: "associate",
      label: "Link token",
      rows: [
        ["Token", `f${pool.token0}-${pool.token1} (vault share)`],
        ["Why", "Hedera needs it before you can receive it"],
      ],
    });
  }
  steps.push({
    kind: "approve",
    label: `Approve ${pool.token1}`,
    rows: [
      ["Spender", "Familiar vault"],
      ["Cap", `${fmt(amounts[1], 2)} ${pool.token1}`],
    ],
  });
  steps.push({
    kind: "deposit",
    label: "Deposit",
    rows: [
      [pool.token0, fmt(amounts[0], pool.amountDecimals)],
      [pool.token1, fmt(amounts[1], 2)],
      ["Max slippage", `${draft.slippage * 100}%`],
      ["Autonomy", `${presetById(draft.preset).name} · starts at Tier 0`],
    ],
  });
  return steps;
}

function hexFrom(seed: string, bytes: number): Hex {
  let h = 2166136261;
  let out = "";
  for (let i = 0; out.length < bytes * 2; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i % seed.length) ^ i, 16777619) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return `0x${out.slice(0, bytes * 2)}`;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stand-in until the vault contracts and agent registry are deployed: no transaction is sent, hashes are fake,
 * and the UI marks every result "Simulated".
 */
export function createSimulatedVaultClient(confirm: (step: SignStep) => Promise<boolean>): VaultClient {
  return {
    simulated: true,
    steps: signSteps,
    async runStep(draft, step) {
      if (!(await confirm(step))) throw new WalletRejectedError();
      await wait(700);
      return { txHash: hexFrom(`${draft.owner}:${step.kind}:${Date.now()}`, 32) };
    },
    async finish(draft, results) {
      await wait(500);
      const seed = `${draft.owner}:${draft.pool.id}:${Date.now()}`;
      const depositTx = results.at(-1)?.txHash ?? hexFrom(seed, 32);
      return {
        id: `${draft.pool.id}-${depositTx.slice(2, 8)}`,
        vault: hexFrom(`${seed}:vault`, 20),
        chain: draft.pool.chain,
        depositTx,
        agent: {
          address: hexFrom(`${draft.owner}:agent`, 20),
          agentId: 12,
          registrations: [
            { chain: "unichain-sepolia", txHash: hexFrom(`${seed}:8004:u`, 32) },
            { chain: "hedera-testnet", txHash: hexFrom(`${seed}:8004:h`, 32) },
          ],
        },
      };
    },
  };
}
