/**
 * One big test swap that pushes our pool away from its price, as a large trade would: for checking that the bot
 * pulls it back and that drift.ts reports the gap (scene 2e, sol-vault.html?scene=drift).
 *
 *   node sol/devnet/src/nudge.ts --cluster localnet --pct 2.6 [--pair jup]   # + pushes the price up, - down
 */
import { connect, describeError, explorerLink, loadSigner } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { readPoolState, swapInPool } from "./orca.ts";
import { parsePairId, requirePair } from "./pair.ts";
import { planFollowSwap, sqrtPriceX64ToPrice } from "./pool-math.ts";

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const deployment = requirePair(cluster.name, parsePairId(flags.get("pair")));
  const pct = Number(flags.get("pct") ?? 2.6);
  if (!Number.isFinite(pct) || pct === 0) throw new Error("--pct must be a non-zero number");
  const chain = connect(cluster);
  const signer = await loadSigner(cluster);

  const before = await readPoolState(chain, deployment);
  const priceBefore = sqrtPriceX64ToPrice(before.sqrtPriceX64, before.decimalsA, before.decimalsB);
  const plan = planFollowSwap(before, priceBefore * (1 + pct / 100), {
    deadbandPct: 0,
    maxInputA: 2n ** 63n,
    maxInputB: 2n ** 63n,
  });
  if (!plan) throw new Error("Nothing to swap");
  const signature = await swapInPool(chain, deployment, signer, plan);
  const after = await readPoolState(chain, deployment);
  const priceAfter = sqrtPriceX64ToPrice(after.sqrtPriceX64, after.decimalsA, after.decimalsB);
  console.log(
    `[nudge] ${priceBefore.toFixed(4)} -> ${priceAfter.toFixed(4)} (${((priceAfter / priceBefore - 1) * 100).toFixed(2)}%) · ${explorerLink(cluster, "tx", signature)}`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[nudge] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
