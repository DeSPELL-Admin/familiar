/**
 * The owner's side of the executor's testnet scene (DES-826), signed with the team's injected deployer key:
 *
 *   node --env-file=<agent wallet seed file> --env-file=<team key file> scripts/with-key.mjs -- \
 *     node server/src/executor/demo-owner.ts <chain> <vault> [tier=1] [gas]
 *
 * Brings a vault the deployer owns to where the executor can move it, as an owner does from the web (decision 2,
 * option A): Tier `tier` (setTier), the owner's agent wallet as its agent (setAgent), and at least `gas` native units
 * (default 5 HBAR on Hedera, 0.002 ETH elsewhere) in that wallet. Each step runs only when it is still needed, so a
 * second run sends nothing. Gas limits come from the RPC's estimate: on Hedera, sending to an address with no account
 * creates one (HIP-583) and the relay's estimate includes that fee, where a plain-transfer limit would fail.
 * Settings as for the server (executor/config.ts); the key is read from DEPLOYER_PRIVATE_KEY and never printed.
 */
import { pathToFileURL } from "node:url";
import { CHAIN_KEYS, CHAINS, type ChainKey, type Hex } from "@familiar/shared";
import {
  type Account,
  type Chain,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  isAddress,
  type PublicClient,
  parseAbi,
  parseEther,
  type Transport,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadExecutorSettings } from "./config.ts";
import { errorText, txUrl } from "./executor.ts";
import { FACTORY_ABI, VAULT_ABI } from "./vault.ts";

const OWNER_ABI = parseAbi(["function setTier(uint8 newTier)", "function setAgent(address newAgent)"]);

export interface OwnerStep {
  step: "setTier" | "setAgent" | "gas";
  hash: Hex;
  /** Native units sent along (the agent wallet's gas), not counting the fee. */
  value: bigint;
  /** gasUsed × effectiveGasPrice from the receipt. */
  fee: bigint;
}

export interface OwnerSetup {
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  factory: Hex;
  vault: Hex;
  agent: Hex;
  tier: number;
  gas: bigint;
  log?: (line: string) => void;
}

/** Runs the steps the vault still needs, in order, each waited on; throws on the first that does not succeed. */
export async function prepareVaultForAgent(s: OwnerSetup): Promise<OwnerStep[]> {
  const from = s.wallet.account.address;
  const read = (functionName: "owner" | "tier" | "agent") =>
    s.client.readContract({ address: s.vault, abi: VAULT_ABI, functionName }) as Promise<unknown>;
  const made = await s.client.readContract({
    address: s.factory,
    abi: FACTORY_ABI,
    functionName: "isVault",
    args: [s.vault],
  });
  if (!made) throw new Error(`${s.vault} is not a vault of the factory ${s.factory}`);
  const owner = (await read("owner")) as Hex;
  if (owner.toLowerCase() !== from.toLowerCase()) throw new Error(`the vault's owner is ${owner}, not ${from}`);

  const steps: OwnerStep[] = [];
  const send = async (step: OwnerStep["step"], to: Hex, data: Hex | undefined, value: bigint) => {
    const estimate = await s.client.estimateGas({ account: from, to, data, value });
    const hash = await s.wallet.sendTransaction({ to, data, value, gas: (estimate * 6n) / 5n });
    s.log?.(`${step}: sent ${hash}, waiting for the receipt`);
    const receipt = await s.client.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (receipt.status !== "success") throw new Error(`${step} reverted: ${hash}`);
    const record = { step, hash, value, fee: receipt.gasUsed * receipt.effectiveGasPrice };
    steps.push(record);
    s.log?.(`${step}: ${receipt.status} in block ${receipt.blockNumber}`);
    return record;
  };

  if (Number(await read("tier")) !== s.tier) {
    await send("setTier", s.vault, encodeFunctionData({ abi: OWNER_ABI, functionName: "setTier", args: [s.tier] }), 0n);
  }
  if (((await read("agent")) as Hex).toLowerCase() !== s.agent.toLowerCase()) {
    const data = encodeFunctionData({ abi: OWNER_ABI, functionName: "setAgent", args: [s.agent] });
    await send("setAgent", s.vault, data, 0n);
  }
  const held = await s.client.getBalance({ address: s.agent });
  if (held < s.gas) await send("gas", s.agent, undefined, s.gas - held);
  return steps;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  const [chainArg, vaultArg, tierArg = "1", gasArg] = process.argv.slice(2);
  if (!chainArg || !vaultArg) fail("usage: demo-owner.ts <chain> <vault> [tier=1] [gas]");
  if (!(CHAIN_KEYS as readonly string[]).includes(chainArg)) fail(`chain must be one of ${CHAIN_KEYS.join(", ")}`);
  if (!isAddress(vaultArg, { strict: false })) fail(`${vaultArg} is not an address`);
  const tier = Number(tierArg);
  if (!Number.isInteger(tier) || tier < 0 || tier > 3) fail("tier must be 0 to 3");
  const chain = chainArg as ChainKey;
  if (gasArg !== undefined && !/^\d+(\.\d+)?$/.test(gasArg))
    fail("gas must be a plain non-negative amount, like 0.002");
  const gas = parseEther(gasArg ?? (chain === "hedera-testnet" ? "5" : "0.002"));

  const raw = process.env.DEPLOYER_PRIVATE_KEY;
  delete process.env.DEPLOYER_PRIVATE_KEY;
  if (!raw) fail("DEPLOYER_PRIVATE_KEY is not set: run this through scripts/with-key.mjs");
  const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);

  const settings = loadExecutorSettings();
  if (settings.state === "off") fail(`the executor is off: ${settings.reason}`);
  const link = settings.chains[chain];
  if (!link) fail(`the executor is off on ${chain}: ${settings.off.find((o) => o.chain === chain)?.reason ?? "?"}`);
  const client = createPublicClient({ chain: link.chain, transport: link.transport }) as PublicClient;
  const wallet = createWalletClient({ account, chain: link.chain, transport: link.transport });
  const agent = settings.wallets.of(account.address).address;
  const unit = CHAINS[chain].nativeSymbol;

  const before = await client.getBalance({ address: account.address });
  console.log(`owner ${account.address} (${formatEther(before)} ${unit}), vault ${vaultArg}`);
  console.log(`the owner's agent wallet: ${agent}; target: Tier ${tier}, at least ${formatEther(gas)} ${unit} of gas`);
  const steps = await prepareVaultForAgent({
    client,
    wallet,
    factory: link.factory,
    vault: vaultArg as Hex,
    agent,
    tier,
    gas,
    log: (line) => console.log(line),
  });
  if (steps.length === 0) console.log("nothing to do: the vault and the agent wallet are ready");
  for (const s of steps) {
    console.log(
      `${s.step}: ${txUrl(chain, s.hash)} sent ${formatEther(s.value)} ${unit}, receipt fee ${formatEther(s.fee)} ${unit}`,
    );
  }
  const after = await client.getBalance({ address: account.address });
  console.log(`owner balance ${formatEther(before)} -> ${formatEther(after)} ${unit} (the RPC may lag a few seconds)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => fail(`demo-owner failed: ${errorText(error)}`));
}
