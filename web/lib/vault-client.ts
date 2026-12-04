import type { ChainKey, Hex } from "@familiar/shared";
import type { Amounts } from "./deposit.ts";
import { amount } from "./format.ts";
import type { Call } from "./onchain.ts";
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

/** mint: test tokens the wallet lacks · gas: native coin for the agent wallet (both added at signing time). */
export type SignStepKind = "mint" | "approve" | "gas" | "deposit";

/** One MetaMask confirmation in the sign card. */
export interface SignStep {
  kind: SignStepKind;
  /** Short label on the step chip. */
  label: string;
  /** Rows shown before the user confirms. */
  rows: [string, string][];
  /** Which side of the pool a mint or approve is for (0: the base token, 1: the quote token). */
  token?: 0 | 1;
  /** The transaction the wallet is asked to send (real client only). */
  call?: Call;
}

export interface StepResult {
  txHash: Hex;
}

/** The user's agent wallet and its ERC-8004 identity (DES-826 · DES-831). */
export interface AgentIdentity {
  address: Hex;
  /** ERC-8004 agent id, or null while the wallet is not registered (yet). */
  agentId: number | null;
  /** Registration transactions this flow saw, per chain. */
  registrations: { chain: ChainKey; txHash: Hex }[];
  /** Why the registration did not happen, when it did not (the vault is open either way). */
  registrationError?: string;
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
  /** The steps as Kit announces them, before the wallet is connected. */
  steps(draft: VaultDraft): SignStep[];
  /**
   * The steps to sign for this owner right now, read from the chain (test tokens to mint, gas the agent wallet lacks).
   * Called once per draft when signing starts; the result is kept so a retry resumes the same list. Without it the
   * announced steps are signed.
   */
  plan?(draft: VaultDraft): Promise<SignStep[]>;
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
      if (a.agentId !== null) next = Math.max(next, a.agentId + 1);
    },
  };
}

/** The owner already has a vault on this pool (one per owner and pool); nothing was sent. */
export class VaultExistsError extends Error {
  readonly vault: Hex;
  constructor(vault: Hex) {
    super(`You already have vault ${vault} on this pool`);
    this.name = "VaultExistsError";
    this.vault = vault;
  }
}

export class WalletRejectedError extends Error {
  constructor() {
    super("Rejected in wallet");
    this.name = "WalletRejectedError";
  }
}

/**
 * The sign steps Kit announces for a draft: both sides are ERC20 test tokens on both chains, so each token the range
 * takes is approved to the vault factory, then one deposit creates the vault and adds the liquidity. (The vault issues
 * no share token, so Hedera needs no association step.) The real client adds the transactions, and at signing time
 * drops approvals already given and adds test tokens or agent gas that are missing.
 */
export function signSteps(draft: VaultDraft): SignStep[] {
  const { pool, amounts } = draft;
  const steps: SignStep[] = [];
  const decimals = [pool.amountDecimals, 2] as const;
  const symbols = [pool.token0, pool.token1] as const;
  for (const i of [0, 1] as const) {
    if (!(amounts[i] > 0)) continue;
    steps.push({
      kind: "approve",
      token: i,
      label: `Approve ${symbols[i]}`,
      rows: [
        ["Spender", "Familiar vault factory"],
        ["Cap", `${amount(amounts[i], decimals[i])} ${symbols[i]}`],
      ],
    });
  }
  steps.push({
    kind: "deposit",
    label: "Deposit",
    rows: [
      [pool.token0, amount(amounts[0], pool.amountDecimals)],
      [pool.token1, amount(amounts[1], 2)],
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
