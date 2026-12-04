/**
 * The executor on a testnet vault, one step per run (DES-826 feature test):
 *
 *   node --env-file=<agent wallet env file> src/executor/demo.ts status   <chain> <vault>
 *   node --env-file=<agent wallet env file> src/executor/demo.ts move     <chain> <vault> [shiftTicks] [shareBps=300]
 *   node --env-file=<agent wallet env file> src/executor/demo.ts sign     <chain> <vault> [shiftTicks] [shareBps=2000]
 *   node --env-file=<agent wallet env file> src/executor/demo.ts register <chain> <owner>
 *
 * "move" hands the executor a move routed to execute, as Kit hands over a council decision, and waits for the receipt;
 * "sign" creates the owner's signature request for a move (an over-limit one by default) and prints it; "register"
 * registers the owner's agent wallet in the chain's ERC-8004 registry. Settings as for the server (executor/config.ts).
 * `move` and `register` send a transaction from the agent wallet (its gas). Prints addresses, records and links only.
 */
import { CHAIN_KEYS, type ChainKey, type CouncilDecision, type Hex } from "@familiar/shared";
import { isAddress } from "viem";
import type { MoveIntent } from "../agents/ports.ts";
import { chainSimulator } from "../agents/simulate.ts";
import { loadExecutorSettings } from "./config.ts";
import { Executor, txUrl } from "./executor.ts";
import { readVault, type VaultSnapshot } from "./vault.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const json = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2);

/** A same-width move `shift` ticks over with a swap of `bps` of the vault's value, selling the token it holds more of. */
function intentFor(v: VaultSnapshot, from: Hex, shift: number, bps: number): MoveIntent {
  const price = Number(v.pool.sqrtPriceX96) ** 2 / 2 ** 192;
  const value0 = Number(v.holdings.amount0) * price;
  const value1 = Number(v.holdings.amount1);
  const zeroForOne = value0 >= value1;
  const target = ((value0 + value1) * bps) / 10_000;
  const amountIn = BigInt(Math.floor(zeroForOne ? target / price : target));
  return {
    chain: v.chain,
    vault: v.vault,
    from,
    to: { tickLower: v.range.tickLower + shift, tickUpper: v.range.tickUpper + shift },
    swap: { zeroForOne, amountIn: amountIn.toString(), amountUsd: 0 },
  };
}

const [command, chainArg, target, shiftArg, bpsArg] = process.argv.slice(2);
if (!command || !chainArg || !target)
  fail("usage: demo.ts status|move|sign|register <chain> <vault|owner> [shift] [bps]");
if (!(CHAIN_KEYS as readonly string[]).includes(chainArg)) fail(`chain must be one of ${CHAIN_KEYS.join(", ")}`);
if (!isAddress(target, { strict: false })) fail(`${target} is not an address`);
const chain = chainArg as ChainKey;

const settings = loadExecutorSettings();
if (settings.state === "off") fail(`the executor is off: ${settings.reason}`);
if (!settings.chains[chain]) {
  fail(`the executor is off on ${chain}: ${settings.off.find((o) => o.chain === chain)?.reason ?? "unknown chain"}`);
}
const executor = new Executor({ wallets: settings.wallets, chains: settings.chains });
const client = executor.client(chain);

if (command === "register") {
  const identity = await executor.registerIdentity(chain, target as Hex);
  console.log(json({ ...identity, link: identity.txHash ? txUrl(chain, identity.txHash) : null }));
  process.exit(0);
}

const vault = await readVault(client, chain, target as Hex);
const agent = executor.agentOf(vault.owner);
const status = await executor.agentStatus(vault.owner);
if (command === "status") {
  console.log(
    json({
      vault: vault.vault,
      owner: vault.owner,
      vaultAgent: vault.agent,
      ownersAgentWallet: agent.address,
      tier: vault.tier,
      limit: vault.limit,
      range: vault.range,
      nonce: vault.nonce,
      lastMoveAt: vault.lastMoveAt,
      blockTime: vault.timestamp,
      pool: { tick: vault.pool.tick, tickSpacing: vault.pool.tickSpacing, fee: vault.pool.fee },
      holdings: vault.holdings,
      agentWallet: status,
    }),
  );
  process.exit(0);
}

const width = vault.range.tickUpper - vault.range.tickLower;
const spacing = vault.pool.tickSpacing;
const shift = shiftArg ? Number(shiftArg) : Math.max(spacing, Math.floor(width / 2 / spacing) * spacing);
if (!Number.isInteger(shift) || shift % spacing !== 0) fail(`shift must be a multiple of the tick spacing ${spacing}`);
const meetingId = `demo-${new Date().toISOString()}`;

if (command === "move") {
  const intent = intentFor(vault, agent.address, shift, bpsArg ? Number(bpsArg) : 300);
  const simulator = chainSimulator({ clients: { [chain]: client }, encodeMove: (i) => executor.encodeMove(i) });
  const move = await simulator.prepare(intent);
  const decision = { meetingId, chain, vault: vault.vault, action: "move", route: "execute", to: intent.to };
  const result = await executor.execute(decision as CouncilDecision, move, { notAfter: null });
  if (result.status === "accepted") {
    const receipt = await client.waitForTransactionReceipt({ hash: result.txHash as Hex, timeout: 300_000 });
    console.log(`receipt: ${receipt.status} in block ${receipt.blockNumber} from ${receipt.from}`);
  }
  console.log(json({ result, record: executor.executions()[0] }));
  process.exit(result.status === "accepted" ? 0 : 1);
}

if (command === "sign") {
  const intent = intentFor(vault, agent.address, shift, bpsArg ? Number(bpsArg) : 2000);
  const { requestId } = await executor.requestSignature({
    kind: "move",
    meetingId,
    chain,
    vault: vault.vault,
    to: intent.to,
    toTier: null,
    swap: intent.swap,
    reasons: [`Checked by the executor: a ${bpsArg ?? 2000} bps swap at Tier ${vault.tier}`],
    revert: null,
  });
  console.log(json(executor.signatureRequest(requestId)));
  process.exit(0);
}

fail(`unknown command ${command}`);
