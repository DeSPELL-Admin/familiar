/**
 * Creates our JUP/USDC pool: test JUP (classic SPL Token, 6 decimals, fixed supply), an Orca Whirlpool JUP/USDC
 * pool on the same Orca config and tick spacing as the SOL pool (0.20% on devnet), quoted in the SOL pool's test
 * USDC, at the CoinGecko JUP price, with one wide background position. Prints the pool and writes the record.
 *
 *   node sol/devnet/src/jup-setup.ts --cluster localnet            # after setup.ts (it needs the test USDC)
 *   node --env-file=<team key file> sol/devnet/src/jup-setup.ts --cluster devnet
 *
 * Flags: --usd <n> dollars of JUP in the background position (devnet 120: the SOL pool's 2 SOL at its $60 start;
 * localnet 6000: its 100 SOL; so both pools have about the same depth) · --range <k> position from price/k to price*k (1.5) · --price <usd> initial price
 * instead of CoinGecko · --force make a new pool even if one is recorded · --jup-mint <address> use a test JUP mint
 * an earlier run already made (it must be ours: classic SPL Token, 6 decimals, no mint or freeze authority, sorting
 * before the test USDC, its supply held by the setup key), for a run cut off after the mint landed. A run cut off
 * after the pool landed resumes too: an existing JUP/USDC pool for that mint is reused and only the position is opened.
 * Both tokens are ours, so the liquidity costs no SOL: only rent and fees (balance check: 0.06 SOL).
 */

import { createConcentratedLiquidityPoolInstructions, openPositionInstructions, orderMints } from "@orca-so/whirlpools";
import {
  fetchMaybeFeeTier,
  fetchMaybeWhirlpool,
  getFeeTierAddress,
  getWhirlpoolAddress,
} from "@orca-so/whirlpools-client";
import { type Address, address, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { fetchMaybeMint, fetchMaybeToken, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { Chain } from "./chain.ts";
import { connect, describeError, explorerLink, loadSigner, sendInstructions } from "./chain.ts";
import { ORCA_DEVNET, parseClusterName, readFlags, resolveCluster, safeUrl } from "./cluster.ts";
import {
  type JupPoolDeployment,
  jupDeploymentPath,
  readJupDeployment,
  requireDeployment,
  writeJupDeployment,
} from "./deployment.ts";
import { JUP_COIN_ID } from "./pair.ts";
import { sqrtPriceX64ToPrice } from "./pool-math.ts";
import { coinGeckoOptionsFromEnv, fetchUsdPrice } from "./reference.ts";
import { createFixedSupplyMint, ensureLocalBalance, TICK_SPACING } from "./setup.ts";

export const JUP_DECIMALS = 6;
/** One billion test JUP, minted once to the authority. The mint authority is then revoked. */
export const JUP_SUPPLY = 1_000_000_000n * 10n ** BigInt(JUP_DECIMALS);
/** Rent for the mint, its token account, the pool, its two vaults, tick arrays and the position, and fees. */
const SETUP_SOL = 0.06;

function log(step: string, detail = ""): void {
  console.log(`[jup-setup] ${step}${detail ? `  ${detail}` : ""}`);
}

/** A fresh mint key that sorts before `quote`, so JUP is token A and prices read USDC per JUP, as on mainnet. */
export async function mintKeySortedBefore(quote: string): Promise<KeyPairSigner> {
  for (;;) {
    const candidate = await generateKeyPairSigner();
    if (orderMints(candidate.address, address(quote))[0] === candidate.address) return candidate;
  }
}

/** Checks that a mint left by an earlier run is a test JUP this script would have made. */
async function checkExistingJupMint(chain: Chain, mint: Address, usdcMint: string): Promise<void> {
  const account = await fetchMaybeMint(chain.rpc, mint);
  if (!account.exists) throw new Error(`--jup-mint ${mint} does not exist`);
  const problems = [
    mint === usdcMint && "it is the test USDC",
    account.programAddress !== TOKEN_PROGRAM_ADDRESS && "not a classic SPL Token mint",
    account.data.decimals !== JUP_DECIMALS && `${account.data.decimals} decimals`,
    account.data.mintAuthority.__option === "Some" && "a live mint authority",
    account.data.freezeAuthority.__option === "Some" && "a freeze authority",
    account.data.supply !== JUP_SUPPLY && `supply ${account.data.supply}`,
    orderMints(mint, address(usdcMint))[0] !== mint && "it sorts after the test USDC",
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`--jup-mint ${mint}: ${problems.join(", ")}`);
}

/** The key's balance of a classic SPL token, raw units (0 without a token account). */
async function tokenBalance(chain: Chain, owner: Address, mint: Address): Promise<bigint> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const account = await fetchMaybeToken(chain.rpc, ata);
  return account.exists ? account.data.amount : 0n;
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const chain = connect(cluster);
  const existing = readJupDeployment(cluster.name);
  if (existing && flags.get("force") !== "true") {
    const pool = await fetchMaybeWhirlpool(chain.rpc, address(existing.pool));
    // setup.ts --force makes new test USDC; a JUP pool quoted in the old one no longer pairs with the SOL pool.
    const usdcNow = requireDeployment(cluster.name).usdcMint;
    if (pool.exists && existing.usdcMint !== usdcNow) {
      throw new Error(
        `The recorded JUP pool ${existing.pool} is quoted in ${existing.usdcMint}, not the SOL pool's test USDC ${usdcNow}; run again with --force`,
      );
    }
    if (pool.exists) {
      log("pool already set up", `${existing.pool}  (${jupDeploymentPath(cluster.name)}; --force makes a new one)`);
      console.log(`JUP_POOL=${existing.pool}`);
      return;
    }
    log("recorded pool not found on chain, making a new one", existing.pool);
  }

  const solPool = requireDeployment(cluster.name);
  const authority = await loadSigner(cluster);
  if (authority.address !== solPool.authority) {
    throw new Error(`The key ${authority.address} is not ${solPool.authority}, which holds the test USDC`);
  }
  const usd = Number(flags.get("usd") ?? (cluster.name === "localnet" ? 6000 : 120));
  const rangeFactor = Number(flags.get("range") ?? 1.5);
  if (!(usd > 0) || !(rangeFactor > 1)) throw new Error("--usd must be > 0 and --range > 1");
  log("cluster", `${cluster.name} ${safeUrl(cluster.rpcUrl)} · authority ${authority.address}`);

  const needLamports = BigInt(Math.round(SETUP_SOL * 1e9));
  if (cluster.name === "localnet") {
    await ensureLocalBalance(chain, authority, needLamports + 10n ** 9n);
  } else {
    const { value } = await chain.rpc.getBalance(authority.address).send();
    if (value < needLamports) {
      throw new Error(`${authority.address} has ${Number(value) / 1e9} SOL; JUP setup needs about ${SETUP_SOL} SOL`);
    }
  }

  const [feeTier] = await getFeeTierAddress(TICK_SPACING, ORCA_DEVNET);
  if (!(await fetchMaybeFeeTier(chain.rpc, feeTier)).exists) {
    throw new Error(`Orca fee tier ${feeTier} (tick spacing ${TICK_SPACING}) is missing; is the validator cloning it?`);
  }

  const priceFlag = flags.get("price");
  const initialPrice = priceFlag
    ? Number(priceFlag)
    : (await fetchUsdPrice(JUP_COIN_ID, "JUP", coinGeckoOptionsFromEnv())).price;
  if (!(initialPrice > 0)) throw new Error("No initial price");
  log("initial price", `${initialPrice} USD per JUP (${priceFlag ? "--price" : `CoinGecko ${JUP_COIN_ID}`})`);

  // On devnet the same key also runs the SOL pool's bot, so this difference can include its swaps' fees.
  const balanceBefore = (await chain.rpc.getBalance(authority.address).send()).value;

  let jupMint: Address;
  const reuse = flags.get("jup-mint");
  if (reuse) {
    jupMint = address(reuse);
    await checkExistingJupMint(chain, jupMint, solPool.usdcMint);
    log("test JUP", `${jupMint}  (made by an earlier run; checked: classic SPL Token, fixed supply, no authorities)`);
  } else {
    const jupKey = await mintKeySortedBefore(solPool.usdcMint);
    const mintSignature = await createFixedSupplyMint(chain, authority, jupKey, JUP_DECIMALS, JUP_SUPPLY);
    jupMint = jupKey.address;
    log("test JUP", `${jupMint}  supply 1,000,000,000 · mint and freeze authority none · ${mintSignature}`);
  }

  const usdcMint = address(solPool.usdcMint);
  // A run cut off after the pool landed: reuse that pool (at its own price) and only open the position.
  const [poolAddress] = await getWhirlpoolAddress(jupMint, usdcMint, TICK_SPACING, ORCA_DEVNET);
  const earlier = await fetchMaybeWhirlpool(chain.rpc, poolAddress);
  let poolPrice = initialPrice;
  if (earlier.exists) {
    poolPrice = sqrtPriceX64ToPrice(earlier.data.sqrtPrice, JUP_DECIMALS, solPool.usdcDecimals);
    log("pool", `${poolAddress}  made by an earlier run, at ${poolPrice}; opening the position only`);
  }

  const lower = poolPrice / rangeFactor;
  const upper = poolPrice * rangeFactor;
  const jupRaw = BigInt(Math.round((usd / poolPrice) * 10 ** JUP_DECIMALS));
  // Upper bound for the USDC side; the SDK takes the liquidity both maxima allow, which the JUP side limits.
  const usdcRaw = BigInt(Math.round(usd * 1.1 * 10 ** solPool.usdcDecimals));
  // Check both tokens before sending anything, so a wrong key or mint never leaves a pool without its position.
  const [jupHeld, usdcHeld] = await Promise.all([
    tokenBalance(chain, authority.address, jupMint),
    tokenBalance(chain, authority.address, usdcMint),
  ]);
  if (jupHeld < jupRaw || usdcHeld < usdcRaw) {
    throw new Error(
      `${authority.address} holds ${jupHeld} raw JUP and ${usdcHeld} raw USDC; the position needs ${jupRaw} and up to ${usdcRaw}`,
    );
  }

  if (!earlier.exists) {
    const created = await createConcentratedLiquidityPoolInstructions(chain.rpc, jupMint, usdcMint, TICK_SPACING, {
      initialPrice,
      funder: authority,
      whirlpoolDeployment: ORCA_DEVNET,
    });
    const poolSignature = await sendInstructions(chain, authority, created.instructions);
    log("pool", `${poolAddress}  JUP/USDC at ${initialPrice} · ${poolSignature}`);
  }

  const opened = await openPositionInstructions(
    chain.rpc,
    poolAddress,
    { tokenMaxA: jupRaw, tokenMaxB: usdcRaw },
    lower,
    upper,
    { funder: authority, whirlpoolDeployment: ORCA_DEVNET, slippageToleranceBps: 100 },
  );
  const positionSignature = await sendInstructions(chain, authority, opened.instructions);
  log(
    "background liquidity",
    `position ${opened.positionMint}  ${lower.toFixed(4)} – ${upper.toFixed(4)} · ${positionSignature}`,
  );

  const pool = await fetchMaybeWhirlpool(chain.rpc, poolAddress);
  if (!pool.exists) throw new Error("The pool account is missing after creation");
  const balanceAfter = (await chain.rpc.getBalance(authority.address).send()).value;
  log("SOL spent", `${(Number(balanceBefore - balanceAfter) / 1e9).toFixed(6)} (rent + fees)`);

  const deployment: JupPoolDeployment = {
    cluster: cluster.name,
    createdAt: new Date().toISOString(),
    whirlpoolProgram: ORCA_DEVNET.programId,
    whirlpoolsConfig: ORCA_DEVNET.configAddress,
    feeTier,
    tickSpacing: TICK_SPACING,
    feeRate: pool.data.feeRate,
    jupMint: jupMint,
    jupDecimals: JUP_DECIMALS,
    jupSupply: JUP_SUPPLY.toString(),
    usdcMint: solPool.usdcMint,
    usdcDecimals: solPool.usdcDecimals,
    pool: poolAddress,
    positionMint: opened.positionMint,
    positionRange: { lower, upper },
    authority: authority.address,
    initialPrice: poolPrice,
    priceSource: earlier.exists
      ? "the pool's price (made by an earlier run)"
      : priceFlag
        ? "--price"
        : `coingecko ${JUP_COIN_ID}`,
  };
  writeJupDeployment(deployment);
  log("record", jupDeploymentPath(cluster.name));
  log("explorer", explorerLink(cluster, "address", deployment.pool));
  console.log(`JUP_POOL=${deployment.pool}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[jup-setup] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
