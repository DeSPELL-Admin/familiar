/**
 * Creates our JUP/USDC pool: test JUP (classic SPL Token, 6 decimals, fixed supply), an Orca Whirlpool JUP/USDC
 * pool on the same Orca config and tick spacing as the SOL pool (0.20% on devnet), quoted in the SOL pool's test
 * USDC, at the CoinGecko JUP price, with one wide background position. Prints the pool and writes the record.
 *
 *   node sol/devnet/src/jup-setup.ts --cluster localnet            # after setup.ts (it needs the test USDC)
 *   node --env-file=<team key file> sol/devnet/src/jup-setup.ts --cluster devnet
 *
 * Flags: --usd <n> dollars of JUP in the background position (120: the SOL pool's 2 SOL at its $60 start, so both
 * pools have about the same depth) · --range <k> position from price/k to price*k (1.5) · --price <usd> initial price
 * instead of CoinGecko · --force make a new pool even if one is recorded · --jup-mint <address> use a test JUP mint
 * an earlier run already made (it must be ours: classic SPL Token, 6 decimals, no mint or freeze authority, sorting
 * before the test USDC), for a run cut off after the mint landed.
 * Both tokens are ours, so the liquidity costs no SOL: only rent and fees (balance check: 0.06 SOL).
 */

import { createConcentratedLiquidityPoolInstructions, openPositionInstructions, orderMints } from "@orca-so/whirlpools";
import { fetchMaybeFeeTier, fetchMaybeWhirlpool, getFeeTierAddress } from "@orca-so/whirlpools-client";
import { type Address, address, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { fetchMaybeMint, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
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

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const chain = connect(cluster);
  const existing = readJupDeployment(cluster.name);
  if (existing && flags.get("force") !== "true") {
    const pool = await fetchMaybeWhirlpool(chain.rpc, address(existing.pool));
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
  const usd = Number(flags.get("usd") ?? 120);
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

  const created = await createConcentratedLiquidityPoolInstructions(
    chain.rpc,
    jupMint,
    address(solPool.usdcMint),
    TICK_SPACING,
    { initialPrice, funder: authority, whirlpoolDeployment: ORCA_DEVNET },
  );
  const poolSignature = await sendInstructions(chain, authority, created.instructions);
  log("pool", `${created.poolAddress}  JUP/USDC at ${initialPrice} · ${poolSignature}`);

  const lower = initialPrice / rangeFactor;
  const upper = initialPrice * rangeFactor;
  const jupRaw = BigInt(Math.round((usd / initialPrice) * 10 ** JUP_DECIMALS));
  // Upper bound for the USDC side; the SDK takes the liquidity both maxima allow, which the JUP side limits.
  const usdcRaw = BigInt(Math.round(usd * 1.1 * 10 ** solPool.usdcDecimals));
  const opened = await openPositionInstructions(
    chain.rpc,
    created.poolAddress,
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

  const pool = await fetchMaybeWhirlpool(chain.rpc, created.poolAddress);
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
    pool: created.poolAddress,
    positionMint: opened.positionMint,
    positionRange: { lower, upper },
    authority: authority.address,
    initialPrice,
    priceSource: priceFlag ? "--price" : `coingecko ${JUP_COIN_ID}`,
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
