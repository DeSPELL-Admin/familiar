import { decodeVault, errorFromLogs } from "@familiar/sol-program";
import {
  type Connection,
  Keypair,
  PublicKey,
  type Signer,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { vaultStanding } from "./existing-vaults.ts";
import { hasSol } from "./pools.ts";
import type { CreatedVault, SignStep, StepResult, VaultClient, VaultDraft } from "./vault-client.ts";
import {
  createVaultInstructions,
  DEVNET_STAKE_POOL,
  depositAndOpenInstructions,
  missingTickArrays,
  readDecimals,
  readWhirlpool,
  STAKE_POOL_PROGRAM,
  type StakePoolChoice,
  setStakePoolInstruction,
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
 * Thrown before anything is sent when the owner already has a vault holding a position on the chosen pool (DES-1022):
 * one vault per wallet and pool, so a new one can't start there and its deposit would fail (PositionAlreadyOpen).
 */
export class VaultExistsError extends VaultTxError {
  /** The vault that is already there, for its screen (/vaults/<address>). */
  readonly address: string;
  constructor(address: string) {
    super(`this wallet already has a vault on this pool (${shortAddress(address)}), with a position open`, null);
    this.name = "VaultExistsError";
    this.address = address;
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

/**
 * True when a vault's LST job may act (cap above 0) but it has no stake pool yet (the default all-zero key). An account
 * this build can't read (an older layout) counts as not needing one, so the flow goes on as before.
 */
export function needsStakePool(data: Uint8Array): boolean {
  try {
    const vault = decodeVault(data);
    return vault.jobs.lst.cap > 0 && vault.stakePool === PublicKey.default.toBase58();
  } catch {
    return false;
  }
}

/**
 * Signs `ixs` in Phantom as `o.owner` (with `signers` co-signing), sends and waits for "confirmed". A rejection in
 * Phantom returns "rejected"; a failure throws a `VaultTxError` with the program's error name when the program refused,
 * and an error marked `landedUnknown` when it was sent but its confirmation failed.
 */
export async function sendVaultTransaction(
  o: { connection: Connection; owner: PublicKey; sendTransaction: SendTransaction },
  ixs: TransactionInstruction[],
  signers: Signer[] = [],
): Promise<string | "rejected"> {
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
  let result: Awaited<ReturnType<Connection["confirmTransaction"]>>;
  try {
    result = await o.connection.confirmTransaction({ signature, ...latest }, "confirmed");
  } catch (error) {
    // Sent, but whether it landed is unknown (the wait timed out, the node failed): `landedUnknown` says so, so a
    // caller can look at the chain before treating it as not done. Every other throw here means it did not land.
    const e = error instanceof Error ? error : new Error(String(error));
    throw Object.assign(e, { landedUnknown: true });
  }
  if (result.value.err) {
    const landed = await o.connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const program = errorFromLogs(landed?.meta?.logMessages ?? []);
    throw new VaultTxError(program ? `familiar_vault · ${program}` : JSON.stringify(result.value.err), program);
  }
  return signature;
}

export function createDevnetVaultClient(o: {
  connection: Connection;
  endpoint: string;
  owner: PublicKey;
  agent: PublicKey;
  sendTransaction: SendTransaction;
  /** The LST job's stake pool; our devnet pool by default. */
  stakePool?: StakePoolChoice;
}): VaultClient {
  let pool: WhirlpoolState | null = null;
  let decimals: [number, number] | null = null;
  let vault: PublicKey | null = null;
  let positionMint: PublicKey | null = null;
  let depositSignature: string | null = null;
  let stake: StakePoolChoice | null = null;

  /**
   * Our devnet stake pool when this cluster has it (a local validator usually doesn't): else the LST job holds. Only a
   * found pool is remembered, so a miss is asked again on the next try.
   */
  const stakePool = async (): Promise<StakePoolChoice | null> => {
    if (stake) return stake;
    const choice = o.stakePool ?? DEVNET_STAKE_POOL;
    const info = await o.connection.getAccountInfo(choice.stakePool, "confirmed");
    if (info?.owner.equals(STAKE_POOL_PROGRAM)) stake = choice;
    return stake ?? null;
  };

  const planFor = async (draft: VaultDraft): Promise<VaultPlan> => {
    if (!draft.pool.devnetPool)
      throw new VaultTxError(`${draft.pool.token0}/${draft.pool.token1} has no devnet pool yet`, null);
    const address = new PublicKey(draft.pool.devnetPool);
    if (!pool?.address.equals(address)) {
      pool = await readWhirlpool(o.connection, address);
      decimals = (await readDecimals(o.connection, [pool.mintA, pool.mintB])) as [number, number];
    }
    const caps = capsOf(draft);
    return {
      owner: o.owner,
      agent: o.agent,
      pool,
      decimals: decimals ?? [9, 6],
      caps,
      range: draft.range,
      amounts: draft.amounts,
      stake: caps[3] > 0 ? await stakePool() : null,
    };
  };

  const send = (ixs: TransactionInstruction[], signers: Signer[] = []) => sendVaultTransaction(o, ixs, signers);

  return {
    simulated: false,
    async signStep(step: SignStep, draft: VaultDraft): Promise<StepResult | "rejected"> {
      const plan = await planFor(draft);
      vault = vaultAccounts(plan).vault;
      if (step.kind === "create") {
        // The vault is one per owner and pool: an earlier "Create vault" that went through is not sent again, and the
        // flow deposits into it while it is empty. One holding a position stops here, before anything is signed
        // (DES-1022). A vault made before the stake pool step, with an LST cap, is offered set_stake_pool so its LST
        // job can act; turning that down or a failure leaves the vault as it was (LST holds) and the flow goes on.
        const info = await o.connection.getAccountInfo(vault, "confirmed");
        const standing = vaultStanding(vault, info);
        if (standing?.open) throw new VaultExistsError(standing.address);
        const existing = standing ? info : null;
        if (existing) {
          if (!plan.stake || !needsStakePool(existing.data)) return { signature: null };
          try {
            const r = await send([setStakePoolInstruction(plan.owner, vault, plan.stake)]);
            return { signature: r === "rejected" ? null : r };
          } catch {
            return { signature: null };
          }
        }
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
