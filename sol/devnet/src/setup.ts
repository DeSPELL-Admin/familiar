/**
 * Creates our SOL/USDC pool: test USDC, an Orca Whirlpool pool (Orca's devnet config, tick spacing 64) at the
 * CoinGecko SOL price, and a wide background liquidity position. Prints the pool address and writes the record.
 *
 *   node sol/devnet/src/setup.ts --cluster localnet            # local validator (scripts/local-validator.sh)
 *   node --env-file=<team key file> sol/devnet/src/setup.ts --cluster devnet --sol 2
 *
 * Flags: --sol <n> SOL in the background position (localnet 100, devnet 2) · --range <k> position from price/k to
 * price*k (1.5) · --price <usd> initial price instead of CoinGecko · --force make a new pool even if one is recorded.
 * Running it again without --force only prints the recorded pool.
 */

import { createConcentratedLiquidityPoolInstructions, openPositionInstructions, orderMints } from "@orca-so/whirlpools";
import { fetchMaybeFeeTier, fetchMaybeWhirlpool, getFeeTierAddress } from "@orca-so/whirlpools-client";
import { type Address, address, generateKeyPairSigner, type KeyPairSigner, lamports } from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  AuthorityType,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  getSetAuthorityInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { type Chain, connect, describeError, explorerLink, loadSigner, sendInstructions } from "./chain.ts";
import { NATIVE_MINT, ORCA_DEVNET, parseClusterName, readFlags, resolveCluster, safeUrl } from "./cluster.ts";
import { deploymentPath, type PoolDeployment, readDeployment, writeDeployment } from "./deployment.ts";
import { coinGeckoOptionsFromEnv, fetchSolUsd } from "./reference.ts";

/**
 * Tick spacing 64: the tick grid of Orca's 0.30% pools on mainnet. Orca's devnet config charges 0.20% on this tier
 * and has no 0.30% tier, and only Orca's admin can make a config, so the devnet pool's fee is 0.20%.
 * Scores never use devnet fees (they come from mainnet data), so only the tick grid has to match.
 */
export const TICK_SPACING = 64;
export const USDC_DECIMALS = 6;
/** One billion test USDC, minted once to the authority. The mint authority is then revoked. */
const USDC_SUPPLY = 1_000_000_000n * 10n ** BigInt(USDC_DECIMALS);
const LAMPORTS_PER_SOL = 1_000_000_000n;
/** SOL setup needs beyond the liquidity: rent and fees (0.031 measured on the local validator) plus a margin. */
const SETUP_RENT_SOL = 0.1;

function log(step: string, detail = ""): void {
  console.log(`[setup] ${step}${detail ? `  ${detail}` : ""}`);
}

export async function ensureLocalBalance(chain: Chain, signer: KeyPairSigner, minLamports: bigint): Promise<void> {
  const { value } = await chain.rpc.getBalance(signer.address).send();
  if (value >= minLamports) return;
  const want = minLamports - value + LAMPORTS_PER_SOL;
  const signature = await chain.rpc.requestAirdrop(signer.address, lamports(want)).send();
  for (let i = 0; i < 60; i++) {
    const { value: statuses } = await chain.rpc.getSignatureStatuses([signature]).send();
    const status = statuses[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Local airdrop did not confirm");
}

/** A fresh mint key that sorts after wrapped SOL, so SOL is token A and prices read USDC per SOL, as on mainnet. */
async function mintKeySortedAfterSol(): Promise<KeyPairSigner> {
  for (;;) {
    const candidate = await generateKeyPairSigner();
    if (orderMints(NATIVE_MINT, candidate.address)[0] === NATIVE_MINT) return candidate;
  }
}

/**
 * A classic SPL Token mint (not Token-2022: the vault program takes classic tokens only) with a fixed supply:
 * `supply` raw units minted to the authority's token account, then the mint authority is removed. No freeze
 * authority, so the token passes the vault's token safety check (a live mint or freeze authority blocks).
 */
export async function createFixedSupplyMint(
  chain: Chain,
  authority: KeyPairSigner,
  mint: KeyPairSigner,
  decimals: number,
  supply: bigint,
): Promise<string> {
  const space = BigInt(getMintSize());
  const rent = await chain.rpc.getMinimumBalanceForRentExemption(space).send();
  const [ata] = await findAssociatedTokenPda({
    owner: authority.address,
    mint: mint.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return sendInstructions(chain, authority, [
    getCreateAccountInstruction({
      payer: authority,
      newAccount: mint,
      lamports: rent,
      space,
      programAddress: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeMint2Instruction({
      mint: mint.address,
      decimals,
      mintAuthority: authority.address,
      freezeAuthority: null,
    }),
    getCreateAssociatedTokenIdempotentInstruction({
      payer: authority,
      ata,
      owner: authority.address,
      mint: mint.address,
    }),
    getMintToInstruction({ mint: mint.address, token: ata, mintAuthority: authority, amount: supply }),
    getSetAuthorityInstruction({
      owned: mint.address,
      owner: authority,
      authorityType: AuthorityType.MintTokens,
      newAuthority: null,
    }),
  ]);
}

async function createTestUsdc(chain: Chain, authority: KeyPairSigner): Promise<Address> {
  const mint = await mintKeySortedAfterSol();
  const signature = await createFixedSupplyMint(chain, authority, mint, USDC_DECIMALS, USDC_SUPPLY);
  log("test USDC", `${mint.address}  supply 1,000,000,000 · mint and freeze authority none · ${signature}`);
  return mint.address;
}

export interface SetupOptions {
  chain: Chain;
  authority: KeyPairSigner;
  initialPrice: number;
  liquiditySol: number;
  rangeFactor: number;
}

export async function createPool(options: SetupOptions): Promise<PoolDeployment> {
  const { chain, authority, initialPrice, liquiditySol, rangeFactor } = options;
  const whirlpoolDeployment = ORCA_DEVNET;
  const [feeTier] = await getFeeTierAddress(TICK_SPACING, whirlpoolDeployment);
  const tier = await fetchMaybeFeeTier(chain.rpc, feeTier);
  if (!tier.exists) {
    throw new Error(`Orca fee tier ${feeTier} (tick spacing ${TICK_SPACING}) is missing; is the validator cloning it?`);
  }
  const usdcMint = await createTestUsdc(chain, authority);

  const created = await createConcentratedLiquidityPoolInstructions(chain.rpc, NATIVE_MINT, usdcMint, TICK_SPACING, {
    initialPrice,
    funder: authority,
    whirlpoolDeployment,
  });
  const poolSignature = await sendInstructions(chain, authority, created.instructions);
  log("pool", `${created.poolAddress}  SOL/USDC at ${initialPrice} · ${poolSignature}`);

  const lower = initialPrice / rangeFactor;
  const upper = initialPrice * rangeFactor;
  const solRaw = BigInt(Math.round(liquiditySol * 1e9));
  // Upper bound for the USDC side; the SDK takes the liquidity both maxima allow, which the SOL side limits.
  const usdcRaw = BigInt(Math.round(liquiditySol * initialPrice * 1.1 * 10 ** USDC_DECIMALS));
  const opened = await openPositionInstructions(
    chain.rpc,
    created.poolAddress,
    { tokenMaxA: solRaw, tokenMaxB: usdcRaw },
    lower,
    upper,
    { funder: authority, whirlpoolDeployment, slippageToleranceBps: 100 },
  );
  const positionSignature = await sendInstructions(chain, authority, opened.instructions);
  log(
    "background liquidity",
    `position ${opened.positionMint}  ${lower.toFixed(2)} – ${upper.toFixed(2)} · ${positionSignature}`,
  );

  const pool = await fetchMaybeWhirlpool(chain.rpc, created.poolAddress);
  if (!pool.exists) throw new Error("The pool account is missing after creation");

  return {
    cluster: chain.cluster.name,
    createdAt: new Date().toISOString(),
    whirlpoolProgram: whirlpoolDeployment.programId,
    whirlpoolsConfig: whirlpoolDeployment.configAddress,
    feeTier,
    tickSpacing: TICK_SPACING,
    feeRate: pool.data.feeRate,
    solMint: NATIVE_MINT,
    usdcMint,
    usdcDecimals: USDC_DECIMALS,
    pool: created.poolAddress,
    positionMint: opened.positionMint,
    positionRange: { lower, upper },
    authority: authority.address,
    initialPrice,
  };
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const chain = connect(cluster);
  const existing = readDeployment(cluster.name);
  if (existing && flags.get("force") !== "true") {
    const pool = await fetchMaybeWhirlpool(chain.rpc, address(existing.pool));
    if (pool.exists) {
      log("pool already set up", `${existing.pool}  (${deploymentPath(cluster.name)}; --force makes a new one)`);
      console.log(`POOL=${existing.pool}`);
      return;
    }
    log("recorded pool not found on chain, making a new one", existing.pool);
  }

  const authority = await loadSigner(cluster);
  const liquiditySol = Number(flags.get("sol") ?? (cluster.name === "localnet" ? 100 : 2));
  const rangeFactor = Number(flags.get("range") ?? 1.5);
  if (!(liquiditySol > 0) || !(rangeFactor > 1)) throw new Error("--sol must be > 0 and --range > 1");
  log("cluster", `${cluster.name} ${safeUrl(cluster.rpcUrl)} · authority ${authority.address}`);

  // On top of the liquidity: rent for the mint, pool, vaults, tick arrays and position, and fees (see README).
  const needLamports = BigInt(Math.round((liquiditySol + SETUP_RENT_SOL) * 1e9));
  if (cluster.name === "localnet") {
    await ensureLocalBalance(chain, authority, needLamports + 100n * LAMPORTS_PER_SOL);
  } else {
    const { value } = await chain.rpc.getBalance(authority.address).send();
    if (value < needLamports) {
      throw new Error(
        `${authority.address} has ${Number(value) / 1e9} SOL; setup needs about ${Number(needLamports) / 1e9} SOL`,
      );
    }
  }

  const priceFlag = flags.get("price");
  const initialPrice = priceFlag ? Number(priceFlag) : (await fetchSolUsd(coinGeckoOptionsFromEnv())).price;
  if (!(initialPrice > 0)) throw new Error("No initial price");
  log("initial price", `${initialPrice} USD per SOL (${priceFlag ? "--price" : "CoinGecko"})`);

  const balanceBefore = (await chain.rpc.getBalance(authority.address).send()).value;
  const deployment = await createPool({ chain, authority, initialPrice, liquiditySol, rangeFactor });
  const balanceAfter = (await chain.rpc.getBalance(authority.address).send()).value;
  log(
    "SOL spent",
    `${(Number(balanceBefore - balanceAfter) / 1e9).toFixed(6)} (liquidity ${liquiditySol} + rent + fees)`,
  );
  writeDeployment(deployment);
  log("record", deploymentPath(cluster.name));
  log("explorer", explorerLink(cluster, "address", deployment.pool));
  console.log(`POOL=${deployment.pool}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[setup] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
