import { errorFromLogs } from "@familiar/sol-program";
import {
  type Connection,
  Keypair,
  PublicKey,
  type Signer,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { hasSol } from "./pools.ts";
import type { CreatedVault, SignStep, StepResult, VaultClient, VaultDraft } from "./vault-client.ts";
import {
  createVaultInstructions,
  depositAndOpenInstructions,
  missingTickArrays,
  readDecimals,
  readWhirlpool,
  type VaultPlan,
  vaultAccounts,
  type WhirlpoolState,
} from "./vault-tx.ts";

/**
 * The real client: each step is a devnet transaction built from the familiar_vault IDL and signed in Phantom.
 * Phantom shows its own window, so the app's look-alike window is not used. A rejection in Phantom returns
 * "rejected"; any other failure throws a `VaultTxError` with the program's error name when the program refused.
 */

export type SendTransaction = (
  tx: Transaction,
  connection: Connection,
  options?: { signers?: Signer[] },
) => Promise<string>;

const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export class VaultTxError extends Error {
  /** familiar_vault's own error ("OverTierLimit"), when the program refused. */
  readonly program: string | null;
  constructor(message: string, program: string | null) {
    super(message);
    this.name = "VaultTxError";
    this.program = program;
  }
}

/**
 * The agent key the vault is created with, or null when it isn't a valid key. The new-vault page reads
 * `SOL_AGENT_ADDRESS` on the server at request time (no rebuild to change it) and passes it down.
 */
export function agentAddress(raw: string | null | undefined): PublicKey | null {
  try {
    return raw?.trim() ? new PublicKey(raw.trim()) : null;
  } catch {
    return null;
  }
}

export function explorerTx(signature: string, endpoint: string): string {
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)/.test(endpoint);
  const cluster = local ? `custom&customUrl=${encodeURIComponent(endpoint)}` : "devnet";
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}

/** Phantom (and the adapter) report a user's "Cancel" this way. */
export function isRejection(error: unknown): boolean {
  const e = error as { name?: string; message?: string; error?: { code?: number } } | null;
  if (!e) return false;
  if (e.error?.code === 4001) return true;
  return /reject|cancel|declin/i.test(`${e.message ?? ""}`) && /Wallet/.test(e.name ?? "Wallet");
}

/** Logs a failed send carries (web3.js SendTransactionError, or the adapter's error wrapping it). */
function logsOf(error: unknown): string[] {
  const seen = new Set<unknown>();
  let e: unknown = error;
  while (e && typeof e === "object" && !seen.has(e)) {
    seen.add(e);
    const o = e as { logs?: unknown; transactionLogs?: unknown; error?: unknown; cause?: unknown };
    for (const logs of [o.logs, o.transactionLogs]) if (Array.isArray(logs)) return logs.map(String);
    e = o.error ?? o.cause;
  }
  return [];
}

/** The vault's caps per job from the owner's ceilings: a job switched off gets cap 0. */
export function capsOf(draft: VaultDraft): [number, number, number, number] {
  const { ceilings, switches, pool } = draft;
  return [
    ceilings.lp,
    ceilings.rebalance,
    switches.hedge ? ceilings.hedge : 0,
    switches.lst && hasSol(pool) ? ceilings.lst : 0,
  ];
}

export function createDevnetVaultClient(o: {
  connection: Connection;
  endpoint: string;
  owner: PublicKey;
  agent: PublicKey;
  sendTransaction: SendTransaction;
}): VaultClient {
  let pool: WhirlpoolState | null = null;
  let decimals: [number, number] | null = null;
  let vault: PublicKey | null = null;
  let positionMint: PublicKey | null = null;
  let depositSignature: string | null = null;

  const planFor = async (draft: VaultDraft): Promise<VaultPlan> => {
    if (!draft.pool.devnetPool)
      throw new VaultTxError(`${draft.pool.token0}/${draft.pool.token1} has no devnet pool yet`, null);
    const address = new PublicKey(draft.pool.devnetPool);
    if (!pool?.address.equals(address)) {
      pool = await readWhirlpool(o.connection, address);
      decimals = (await readDecimals(o.connection, [pool.mintA, pool.mintB])) as [number, number];
    }
    return {
      owner: o.owner,
      agent: o.agent,
      pool,
      decimals: decimals ?? [9, 6],
      caps: capsOf(draft),
      range: draft.range,
      amounts: draft.amounts,
    };
  };

  const send = async (ixs: TransactionInstruction[], signers: Signer[] = []): Promise<string | "rejected"> => {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = o.owner;
    const latest = await o.connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = latest.blockhash;
    let signature: string;
    try {
      signature = await o.sendTransaction(tx, o.connection, signers.length ? { signers } : {});
    } catch (error) {
      if (isRejection(error)) return "rejected";
      const program = errorFromLogs(logsOf(error));
      const message = error instanceof Error ? error.message : String(error);
      throw new VaultTxError(program ? `familiar_vault · ${program}` : message, program);
    }
    const result = await o.connection.confirmTransaction({ signature, ...latest }, "confirmed");
    if (result.value.err) {
      const tx = await o.connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const program = errorFromLogs(tx?.meta?.logMessages ?? []);
      throw new VaultTxError(program ? `familiar_vault · ${program}` : JSON.stringify(result.value.err), program);
    }
    return signature;
  };

  return {
    simulated: false,
    async signStep(step: SignStep, draft: VaultDraft): Promise<StepResult | "rejected"> {
      const plan = await planFor(draft);
      vault = vaultAccounts(plan).vault;
      if (step.kind === "create") {
        // The vault is one per owner and pool: an earlier "Create vault" that went through is not sent again.
        if (await o.connection.getAccountInfo(vault, "confirmed")) return { signature: null };
        const missing = await missingTickArrays(o.connection, plan);
        const r = await send(createVaultInstructions(plan, missing));
        return r === "rejected" ? r : { signature: r };
      }
      const mint = Keypair.generate();
      const r = await send(depositAndOpenInstructions(plan, mint.publicKey), [mint]);
      if (r === "rejected") return r;
      positionMint = mint.publicKey;
      depositSignature = r;
      return { signature: r };
    },
    created(): CreatedVault {
      return {
        address: vault ? vault.toBase58() : null,
        vaultAccount: vault ? shortAddress(vault.toBase58()) : "—",
        positionNft: positionMint ? shortAddress(positionMint.toBase58()) : "—",
        explorerUrl: depositSignature ? explorerTx(depositSignature, o.endpoint) : null,
        // The agent writes the vault's Memo log from its first meeting on.
        memo: { seq: 1, signature: null, explorer: null },
      };
    },
  };
}
