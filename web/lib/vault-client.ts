import type { ChainKey, Hex } from "@familiar/shared";
import type { Amounts } from "./deposit.ts";
import { amount } from "./format.ts";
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
  /**
   * Sends one step from `draft.owner` on the pool's chain. Rejects with WalletRejectedError when the user says no,
   * and with SessionChangedError when the wallet is no longer on that account or chain (MetaMask refuses a
   * transaction whose sender isn't the selected account).
   */
  runStep(draft: VaultDraft, step: SignStep): Promise<StepResult>;
  /** Called after the last step: reads the new vault and registers the agent wallet, or reuses the user's one. */
  finish(draft: VaultDraft, results: StepResult[]): Promise<CreatedVault>;
}

export class SessionChangedError extends Error {
  readonly what: "account" | "chain";
  constructor(what: "account" | "chain") {
    super(`Wallet ${what} changed`);
    this.name = "SessionChangedError";
    this.what = what;
  }
}

/** Where agent identities are looked up: one per user, reused for every vault they make. */
export interface AgentDirectory {
  find(owner: Hex): AgentIdentity | null;
  /** Next free ERC-8004 id for a new identity. */
  nextId(): number;
  /** Called with the identity a vault ended up with. */
  remember(owner: Hex, agent: AgentIdentity): void;
}

/** In-memory directory (tests, and the fallback when the browser can't store anything). */
export function memoryAgentDirectory(firstId = 12): AgentDirectory {
  const byOwner = new Map<string, AgentIdentity>();
  let next = firstId;
  return {
    find: (owner) => byOwner.get(owner.toLowerCase()) ?? null,
    nextId: () => next,
    remember(owner, a) {
      byOwner.set(owner.toLowerCase(), a);
      next = Math.max(next, a.agentId + 1);
    },
  };
}

export class WalletRejectedError extends Error {
  constructor() {
    super("Rejected in wallet");
    this.name = "WalletRejectedError";
  }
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
  // token0 (ETH, HBAR) is the chain's own coin and goes in with the deposit; only the token1 side needs an
  // allowance, and only when the range takes some of it.
  if (amounts[1] > 0) {
    steps.push({
      kind: "approve",
      label: `Approve ${pool.token1}`,
      rows: [
        ["Spender", "Familiar vault"],
        ["Cap", `${amount(amounts[1], 2)} ${pool.token1}`],
      ],
    });
  }
  steps.push({
    kind: "deposit",
    label: "Deposit",
    rows: [
      [pool.token0, amount(amounts[0], pool.amountDecimals)],
      [pool.token1, amount(amounts[1], 2)],
      ["Max slippage", `${draft.slippage * 100}%`],
      ["Autonomy", `${presetById(draft.preset).name} · starts at Tier 0`],
    ],
  });
  return steps;
}

/** Stable fake hex for a seed: the whole seed is hashed first, then expanded. */
export function hexFrom(seed: string, bytes: number): Hex {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  let out = "";
  for (let i = 0; out.length < bytes * 2; i++) {
    h = Math.imul(h ^ (i + 0x9e3779b9), 16777619) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return `0x${out.slice(0, bytes * 2)}`;
}

/** Fresh random fake hex, for things that must differ on every run (receipts, vault ids). */
function randomHex(bytes: number): Hex {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stand-in until the vault contracts and agent registry are deployed: no transaction is sent, hashes are fake,
 * and the UI marks every result "Simulated".
 */
export function createSimulatedVaultClient(opts: {
  confirm: (step: SignStep) => Promise<boolean>;
  /** The wallet's account and chain id right now; checked after each confirm like MetaMask checks the sender. */
  session?: () => Promise<{ account: string | null; chainId: number | null }>;
  agents?: AgentDirectory;
  chainIdOf?: (chain: ChainKey) => number;
}): VaultClient {
  const agents = opts.agents ?? memoryAgentDirectory();
  return {
    simulated: true,
    steps: signSteps,
    async runStep(draft, step) {
      if (!(await opts.confirm(step))) throw new WalletRejectedError();
      if (opts.session) {
        const now = await opts.session();
        if (now.account?.toLowerCase() !== draft.owner.toLowerCase()) throw new SessionChangedError("account");
        if (opts.chainIdOf && now.chainId !== opts.chainIdOf(draft.pool.chain)) throw new SessionChangedError("chain");
      }
      await wait(700);
      return { txHash: randomHex(32) };
    },
    async finish(draft, results) {
      await wait(500);
      const depositTx = results.at(-1)?.txHash ?? randomHex(32);
      // One agent wallet and one ERC-8004 identity per user (DES-826): a second vault reuses them.
      const agent: AgentIdentity = agents.find(draft.owner) ?? {
        address: hexFrom(`agent:${draft.owner.toLowerCase()}`, 20),
        agentId: agents.nextId(),
        registrations: [
          { chain: "unichain-sepolia", txHash: randomHex(32) },
          { chain: "hedera-testnet", txHash: randomHex(32) },
        ],
      };
      agents.remember(draft.owner, agent);
      return {
        id: `${draft.pool.id}-${randomHex(6).slice(2)}`,
        vault: randomHex(20),
        chain: draft.pool.chain,
        depositTx,
        agent,
      };
    },
  };
}
