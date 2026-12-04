import type { ChainKey, Hex } from "@familiar/shared";
import { CHAINS } from "@familiar/shared";
import { decodeFunctionResult, encodeFunctionData, formatUnits, zeroAddress } from "viem";
import { amount } from "./format.ts";
import {
  AGENT_GAS,
  amountUnits,
  approveCall,
  type Call,
  createVaultCall,
  DEPLOYMENTS,
  FACTORY_ABI,
  mintCall,
  type PoolDeployment,
  TOKEN_ABI,
  txUrl,
} from "./onchain.ts";
import {
  encodeOwnerSession,
  OWNER_SESSION_HEADER,
  ownerSession,
  ownerSessionSignRequest,
  type SignedOwnerSession,
} from "./owner-session.ts";
import {
  type AgentIdentity,
  type CreatedVault,
  SessionChangedError,
  type SignStep,
  type StepResult,
  signSteps,
  type VaultClient,
  type VaultDraft,
  VaultExistsError,
  WalletRejectedError,
} from "./vault-client.ts";

/** An EIP-1193 `request` (MetaMask's window.ethereum.request). */
export type ProviderRequest = (args: { method: string; params?: unknown[] }) => Promise<unknown>;

/** What GET /agents/:owner answers (DES-826 `AgentStatus`), the fields this client reads. */
export interface AgentStatusView {
  owner: Hex;
  agent: Hex;
  chains: (
    | { chain: ChainKey; balance: string; registered: boolean | null; agentId: string | null }
    | {
        chain: ChainKey;
        error: string;
      }
  )[];
}

interface IdentityView {
  chain: ChainKey;
  address: Hex;
  agentId: string | null;
  txHash: Hex | null;
}

function isUserRejection(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === 4001;
}

function errorText(body: unknown, status: number): string {
  if (typeof body === "object" && body !== null) {
    const b = body as { error?: unknown; reason?: unknown };
    const parts = [b.error, b.reason].filter((x): x is string => typeof x === "string" && x.length > 0);
    if (parts.length) return parts.join(": ");
  }
  return `the server answered ${status}`;
}

const hexValue = (n: bigint) => `0x${n.toString(16)}`;

/**
 * Creates the vault through the user's wallet (DES-816 factory on the DES-817/818 deployments) and has the server
 * register the agent wallet in ERC-8004 (DES-826 · DES-831):
 *
 *   mint (only test tokens the wallet lacks) → approve each token to the factory (only when the allowance is short)
 *   → gas for the agent wallet (only when it is low) → createVault → one EIP-712 owner session → POST identity
 *
 * Reads go through the wallet's own RPC (the wallet is on the pool's chain while signing); the agent wallet and the
 * registration come from the server through /api/agents.
 */
export function createChainVaultClient(opts: {
  request: ProviderRequest;
  /** The wallet's account and chain right now; checked before every transaction, like MetaMask checks the sender. */
  session: () => Promise<{ account: string | null; chainId: number | null }>;
  fetch?: typeof fetch;
  pollMs?: number;
  receiptTimeoutMs?: number;
  now?: () => number;
  /** Where each pool's contracts are (tests point it at a local chain). */
  deployments?: Record<VaultDraft["pool"]["id"], PoolDeployment>;
}): VaultClient {
  const { request } = opts;
  const http = opts.fetch ?? ((input, init) => fetch(input, init));
  const pollMs = opts.pollMs ?? 1500;
  const receiptTimeoutMs = opts.receiptTimeoutMs ?? 180_000;
  const now = opts.now ?? Date.now;
  const agents = new Map<string, Hex>();

  const deployments = opts.deployments ?? DEPLOYMENTS;
  const deploymentOf = (draft: VaultDraft): PoolDeployment => deployments[draft.pool.id];

  async function read<T>(to: Hex, abi: typeof TOKEN_ABI | typeof FACTORY_ABI, fn: string, args: unknown[]) {
    const data = encodeFunctionData({ abi, functionName: fn, args } as Parameters<typeof encodeFunctionData>[0]);
    const out = (await request({ method: "eth_call", params: [{ to, data }, "latest"] })) as Hex;
    return decodeFunctionResult({ abi, functionName: fn, data: out } as Parameters<
      typeof decodeFunctionResult
    >[0]) as T;
  }

  async function agentStatus(owner: Hex): Promise<AgentStatusView> {
    const res = await http(`/api/agents/${owner}`, { cache: "no-store" });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`The agent wallet is not available (${errorText(body, res.status)})`);
    const status = body as AgentStatusView;
    agents.set(owner.toLowerCase(), status.agent);
    return status;
  }

  async function checkSession(draft: VaultDraft): Promise<void> {
    const now = await opts.session();
    if (now.account?.toLowerCase() !== draft.owner.toLowerCase()) throw new SessionChangedError("account");
    if (now.chainId !== CHAINS[draft.pool.chain].chainId) throw new SessionChangedError("chain");
  }

  async function receipt(chain: ChainKey, hash: Hex): Promise<void> {
    const until = now() + receiptTimeoutMs;
    for (;;) {
      const r = (await request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null)) as {
        status?: string;
      } | null;
      if (r?.status === "0x1") return;
      if (r?.status === "0x0") throw new Error(`The transaction failed on chain: ${txUrl(chain, hash)}`);
      if (now() > until) throw new Error(`No receipt yet for ${txUrl(chain, hash)}; check it in the explorer`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** The announced steps (vault-client `signSteps`) with their transactions: approvals to the factory, then createVault. */
  function announce(draft: VaultDraft, d: PoolDeployment, agent: Hex | null = null): SignStep[] {
    const units = amountUnits(d, draft.amounts);
    const tokens = [d.baseToken, d.quoteToken] as const;
    const testSymbols = [d.baseSymbol, d.quoteSymbol] as const;
    const symbols = [draft.pool.token0, draft.pool.token1] as const;
    return signSteps(draft).flatMap((step): SignStep[] => {
      if (step.kind === "approve" && step.token !== undefined) {
        const i = step.token;
        if (units[i] === 0n) return [];
        return [
          {
            ...step,
            rows: [["Token", `${testSymbols[i]} (test ${symbols[i]})`], ...step.rows],
            call: approveCall(tokens[i], d.factory, units[i]),
          },
        ];
      }
      if (step.kind === "deposit" && agent) {
        return [
          {
            ...step,
            rows: [...step.rows, ["Agent wallet", `${agent.slice(0, 6)}…${agent.slice(-4)}`]],
            call: createVaultCall(d, { range: draft.range, amounts: draft.amounts, agent, tierCeiling: draft.preset }),
          },
        ];
      }
      return [step];
    });
  }

  function signSession(draft: VaultDraft, vault: Hex): Promise<SignedOwnerSession> {
    return ownerSession(
      draft.pool.chain,
      vault,
      draft.owner,
      async (s) => {
        try {
          return (await request({
            method: "eth_signTypedData_v4",
            params: [draft.owner, ownerSessionSignRequest(s)],
          })) as Hex;
        } catch (e) {
          if (isUserRejection(e)) throw new WalletRejectedError();
          throw e;
        }
      },
      now,
    );
  }

  async function register(draft: VaultDraft, session: SignedOwnerSession): Promise<IdentityView | string> {
    try {
      const res = await http(`/api/agents/${draft.owner}/identity`, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json", [OWNER_SESSION_HEADER]: encodeOwnerSession(session) },
        body: JSON.stringify({ chain: draft.pool.chain }),
      });
      const body = (await res.json().catch(() => null)) as {
        identities?: IdentityView[];
        errors?: { chain: ChainKey; error: string }[];
      } | null;
      const found = body?.identities?.find((x) => x.chain === draft.pool.chain);
      if (res.ok && found) return found;
      return body?.errors?.find((x) => x.chain === draft.pool.chain)?.error ?? errorText(body, res.status);
    } catch {
      return "the server did not answer";
    }
  }

  return {
    simulated: false,

    steps: (draft) => announce(draft, deploymentOf(draft)),

    async plan(draft) {
      // Everything below is read through MetaMask: as the owner, on the vault's chain.
      await checkSession(draft);
      const d = deploymentOf(draft);
      const { owner } = draft;
      const [status, existing] = await Promise.all([
        agentStatus(owner),
        read<Hex>(d.factory, FACTORY_ABI, "vaultOf", [owner, d.poolId]),
      ]);
      if (existing && existing !== zeroAddress) throw new VaultExistsError(existing);
      const units = amountUnits(d, draft.amounts);
      const tokens = [d.baseToken, d.quoteToken] as const;
      const [balances, allowances] = await Promise.all([
        Promise.all(tokens.map((t) => read<bigint>(t, TOKEN_ABI, "balanceOf", [owner]))),
        Promise.all(tokens.map((t) => read<bigint>(t, TOKEN_ABI, "allowance", [owner, d.factory]))),
      ]);
      const symbols = [draft.pool.token0, draft.pool.token1] as const;
      const testSymbols = [d.baseSymbol, d.quoteSymbol] as const;
      const decimals = [d.baseDecimals, d.quoteDecimals] as const;
      const steps: SignStep[] = [];
      for (const i of [0, 1] as const) {
        const short = units[i] - (balances[i] ?? 0n);
        if (short <= 0n) continue;
        steps.push({
          kind: "mint",
          token: i,
          label: `Get test ${symbols[i]}`,
          rows: [
            ["Token", `${testSymbols[i]} (test ${symbols[i]}, free to mint)`],
            ["Amount", `${amount(Number(formatUnits(short, decimals[i])), i === 0 ? draft.pool.amountDecimals : 2)}`],
            ["Why", "Your wallet holds less than the deposit"],
          ],
          call: mintCall(tokens[i], owner, short),
        });
      }
      const announced = announce(draft, d, status.agent);
      for (const step of announced) {
        if (step.kind !== "approve" || step.token === undefined) continue;
        if ((allowances[step.token] ?? 0n) >= units[step.token]) continue;
        steps.push(step);
      }
      const gas = AGENT_GAS[draft.pool.chain];
      const onChain = status.chains.find((c) => c.chain === draft.pool.chain);
      // Without the agent's balance there is no knowing whether it needs gas: stop before anything is signed rather
      // than open a vault whose agent cannot pay for its moves or its ERC-8004 registration.
      if (!onChain) throw new Error(`the executor does not run ${CHAINS[draft.pool.chain].name}`);
      if (!("balance" in onChain)) {
        throw new Error(
          `the agent wallet's balance on ${CHAINS[draft.pool.chain].name} could not be read (${onChain.error})`,
        );
      }
      if (BigInt(onChain.balance) < gas.floor) {
        const call: Call = { to: status.agent, data: "0x", value: gas.send };
        steps.push({
          kind: "gas",
          label: "Agent gas",
          rows: [
            ["To", `Your agent wallet ${status.agent.slice(0, 6)}…${status.agent.slice(-4)}`],
            ["Amount", gas.text],
            ["Why", "It pays the gas of its moves; it can’t withdraw"],
          ],
          call,
        });
      }
      const deposit = announced.at(-1);
      if (deposit?.kind !== "deposit" || !deposit.call) throw new Error("No deposit step");
      steps.push(deposit);
      return steps;
    },

    async runStep(draft, step) {
      if (!step.call) throw new Error(`The ${step.label} step has no transaction`);
      await checkSession(draft);
      const { to, data, value } = step.call;
      let hash: Hex;
      try {
        hash = (await request({
          method: "eth_sendTransaction",
          params: [{ from: draft.owner, to, data, ...(value ? { value: hexValue(value) } : {}) }],
        })) as Hex;
      } catch (e) {
        if (isUserRejection(e)) throw new WalletRejectedError();
        throw e;
      }
      await receipt(draft.pool.chain, hash);
      return { txHash: hash };
    },

    async finish(draft, results: StepResult[]): Promise<CreatedVault> {
      // The vault is read through MetaMask, so first check it is still the owner on the vault's chain.
      await checkSession(draft);
      const d = deploymentOf(draft);
      const vault = await read<Hex>(d.factory, FACTORY_ABI, "vaultOf", [draft.owner, d.poolId]);
      if (!vault || vault === zeroAddress)
        throw new Error("The deposit went through but the factory shows no vault yet");
      const depositTx = results.at(-1)?.txHash;
      if (!depositTx) throw new Error("No deposit receipt");
      const session = await signSession(draft, vault);
      const address = agents.get(draft.owner.toLowerCase()) ?? (await agentStatus(draft.owner)).agent;
      const got = await register(draft, session);
      const agent: AgentIdentity =
        typeof got === "string"
          ? { address, agentId: null, registrations: [], registrationError: got }
          : {
              address: got.address,
              agentId: got.agentId === null ? null : Number(got.agentId),
              registrations: got.txHash ? [{ chain: draft.pool.chain, txHash: got.txHash }] : [],
            };
      return {
        id: `${draft.pool.id}-${vault.slice(2, 14).toLowerCase()}`,
        vault,
        chain: draft.pool.chain,
        depositTx,
        agent,
      };
    },
  };
}
