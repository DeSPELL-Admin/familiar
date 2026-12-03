import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { ChainKey, Hex } from "@familiar/shared";
import { english, generateMnemonic } from "viem/accounts";
import { createHttpServer } from "../http.ts";
import { loadExecutorSettings, loadExecutorSettingsOrOff } from "./config.ts";
import type { AgentStatus, SignatureRequestRecord } from "./executor.ts";
import type { AgentIdentity } from "./identity.ts";
import type { ExecutorView } from "./routes.ts";

const OWNER: Hex = "0x1111111111111111111111111111111111111111";
const AGENT: Hex = "0x2222222222222222222222222222222222222222";
const VAULT: Hex = "0x3333333333333333333333333333333333333333";
const SIGNATURE = `0x${"ab".repeat(65)}` as Hex;

const request = {
  id: "sig_1",
  kind: "move",
  chain: "unichain-sepolia",
  vault: VAULT,
  owner: OWNER,
  agent: AGENT,
  status: "pending",
} as SignatureRequestRecord;
/** A second move request (reject, fit) and a tier raise the routes create. */
const other = { ...request, id: "sig_2" } as SignatureRequestRecord;
const raises: SignatureRequestRecord[] = [];
const requests = () => [request, other, ...raises];
const answer = (id: string, then: (r: SignatureRequestRecord) => void) => {
  const r = requests().find((x) => x.id === id);
  if (!r) throw new Error(`no signature request ${id}`);
  if (r.status !== "pending") throw new Error(`the request is ${r.status}`);
  then(r);
  return r;
};

const calls: string[] = [];
const view: ExecutorView = {
  chains: () => ["unichain-sepolia", "hedera-testnet"],
  agentStatus: async (owner): Promise<AgentStatus> => ({ owner, agent: AGENT, chains: [] }),
  registerIdentity: async (chain: ChainKey, owner): Promise<AgentIdentity> => {
    calls.push(`register ${chain} ${owner}`);
    if (chain === "hedera-testnet") throw new Error("the agent wallet holds 0 HBAR\nURL: https://rpc.example/key");
    return { chain, registry: VAULT, address: AGENT, agentId: "7", txHash: null };
  },
  executions: (filter) => {
    calls.push(`executions ${JSON.stringify(filter)}`);
    return [];
  },
  signatureRequests: (filter) => {
    calls.push(`requests ${JSON.stringify(filter)}`);
    return [request];
  },
  signatureRequest: (id) => requests().find((r) => r.id === id) ?? null,
  requestSignature: async (draft) => {
    calls.push(`request ${draft.kind} ${draft.chain} ${draft.vault} ${draft.toTier}`);
    if (draft.toTier === 0) throw new Error("the vault is at Tier 1; Tier 0 is no raise");
    const id = `sig_raise_${raises.length + 1}`;
    raises.push({ ...request, id, kind: "raise-tier", toTier: draft.toTier, status: "pending" });
    return { requestId: id };
  },
  submitSignature: async (id, signature) => {
    calls.push(`submit ${id} ${signature.slice(0, 6)}`);
    return answer(id, (r) => {
      r.status = "sent";
    });
  },
  rejectSignature: async (id) => {
    calls.push(`reject ${id}`);
    return answer(id, (r) => {
      r.status = "rejected";
    });
  },
  fitPreview: async (id) => {
    calls.push(`fit? ${id}`);
    answer(id, () => {});
    return { fit: null, reason: "the wait between moves has 30 s left" };
  },
  sendFit: async (id, to) => {
    calls.push(`fit ${id} ${to.tickLower}..${to.tickUpper}`);
    return answer(id, (r) => {
      r.status = "sent";
      r.via = "alone";
    });
  },
  confirmTier: async (id, txHash) => {
    calls.push(`tier ${id} ${txHash.slice(0, 6)}`);
    return answer(id, (r) => {
      r.status = "sent";
      r.via = "owner";
    });
  },
};

const on = createHttpServer({ executor: view });
const off = createHttpServer({ executorOff: "AGENT_WALLET_MNEMONIC is not set" });
let onUrl = "";
let offUrl = "";

before(async () => {
  for (const server of [on, off]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onUrl = `http://127.0.0.1:${(on.address() as AddressInfo).port}`;
  offUrl = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
});

after(() => {
  on.close();
  off.close();
});

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("an owner's agent wallet is looked up by address", async () => {
  const res = await fetch(`${onUrl}/agents/${OWNER.toLowerCase()}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as AgentStatus;
  assert.equal(body.owner, OWNER);
  assert.equal(body.agent, AGENT);
  assert.equal((await fetch(`${onUrl}/agents/0x1234`)).status, 400);
});

test("registration runs on every chain unless one is named, and reports each chain's error without RPC details", async () => {
  calls.length = 0;
  const all = await post(`${onUrl}/agents/${OWNER}/identity`, {});
  assert.equal(all.status, 200);
  const body = (await all.json()) as { identities: AgentIdentity[]; errors: { chain: string; error: string }[] };
  assert.deepEqual(
    body.identities.map((i) => i.agentId),
    ["7"],
  );
  assert.deepEqual(body.errors, [{ chain: "hedera-testnet", error: "the agent wallet holds 0 HBAR" }]);
  assert.deepEqual(calls, [`register unichain-sepolia ${OWNER}`, `register hedera-testnet ${OWNER}`]);
  assert.equal((await post(`${onUrl}/agents/${OWNER}/identity`, { chain: "hedera-testnet" })).status, 409);
  assert.equal((await post(`${onUrl}/agents/${OWNER}/identity`, { chain: "mainnet" })).status, 400);
});

test("signature requests are listed, read and signed", async () => {
  calls.length = 0;
  const list = await fetch(`${onUrl}/signatures?chain=unichain-sepolia&vault=${VAULT.toLowerCase()}`);
  assert.equal(list.status, 200);
  assert.equal(((await list.json()) as { requests: unknown[] }).requests.length, 1);
  assert.deepEqual(calls, [`requests {"chain":"unichain-sepolia","vault":"${VAULT}"}`]);
  assert.equal((await fetch(`${onUrl}/signatures?chain=nope`)).status, 400);
  assert.equal((await fetch(`${onUrl}/signatures/sig_1`)).status, 200);
  assert.equal((await fetch(`${onUrl}/signatures/sig_404`)).status, 404);

  assert.equal((await post(`${onUrl}/signatures/sig_1`, { signature: "0x1234" })).status, 400);
  const signed = await post(`${onUrl}/signatures/sig_1`, { signature: SIGNATURE });
  assert.equal(signed.status, 200);
  assert.equal(((await signed.json()) as SignatureRequestRecord).status, "sent");
  // A second submission: the executor refuses, nothing is sent twice.
  const again = await post(`${onUrl}/signatures/sig_1`, { signature: SIGNATURE });
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: "the request is sent" });
  const bad = await fetch(`${onUrl}/signatures/sig_1`, { method: "POST", body: "{nope" });
  assert.equal(bad.status, 400);
});

test("the owner rejects a request or takes the shrunk move; each answers once", async () => {
  calls.length = 0;
  const fit = await fetch(`${onUrl}/signatures/sig_2/fit`);
  assert.equal(fit.status, 200);
  assert.deepEqual(await fit.json(), { fit: null, reason: "the wait between moves has 30 s left" });
  for (const to of [undefined, { tickLower: 10, tickUpper: 10 }, { tickLower: 1.5, tickUpper: 20 }]) {
    assert.equal((await post(`${onUrl}/signatures/sig_2/fit`, { to })).status, 400, JSON.stringify(to));
  }
  const taken = await post(`${onUrl}/signatures/sig_2/fit`, { to: { tickLower: -60, tickUpper: 60 } });
  assert.equal(taken.status, 200);
  assert.equal(((await taken.json()) as SignatureRequestRecord).via, "alone");
  const late = await post(`${onUrl}/signatures/sig_2/reject`, {});
  assert.equal(late.status, 409);
  assert.deepEqual(await late.json(), { error: "the request is sent" });
  assert.equal((await post(`${onUrl}/signatures/sig_404/reject`, {})).status, 404);
  assert.deepEqual(calls, ["fit? sig_2", "fit sig_2 -60..60", "reject sig_2"]);
});

test("a tier raise is created for a vault and answered with the owner's transaction", async () => {
  calls.length = 0;
  for (const body of [
    { kind: "move", chain: "unichain-sepolia", vault: VAULT, toTier: 2 },
    { kind: "raise-tier", chain: "mainnet", vault: VAULT, toTier: 2 },
    { kind: "raise-tier", chain: "unichain-sepolia", vault: "0x12", toTier: 2 },
    { kind: "raise-tier", chain: "unichain-sepolia", vault: VAULT, toTier: 4 },
  ]) {
    assert.equal((await post(`${onUrl}/signatures`, body)).status, 400, JSON.stringify(body));
  }
  const lower = await post(`${onUrl}/signatures`, {
    kind: "raise-tier",
    chain: "unichain-sepolia",
    vault: VAULT,
    toTier: 0,
  });
  assert.equal(lower.status, 409);
  const made = await post(`${onUrl}/signatures`, {
    kind: "raise-tier",
    chain: "unichain-sepolia",
    vault: VAULT.toLowerCase(),
    toTier: 2,
  });
  assert.equal(made.status, 201);
  const raise = (await made.json()) as SignatureRequestRecord;
  assert.equal(raise.kind, "raise-tier");
  assert.equal((await post(`${onUrl}/signatures/${raise.id}/tier`, { txHash: "0x12" })).status, 400);
  const sent = await post(`${onUrl}/signatures/${raise.id}/tier`, { txHash: `0x${"cd".repeat(32)}` });
  assert.equal(sent.status, 200);
  assert.equal(((await sent.json()) as SignatureRequestRecord).via, "owner");
  assert.deepEqual(calls, [
    `request raise-tier unichain-sepolia ${VAULT} 0`,
    `request raise-tier unichain-sepolia ${VAULT} 2`,
    `tier ${raise.id} 0xcdcd`,
  ]);
});

test("executions are listed; other paths under the executor's roots are 404", async () => {
  assert.equal((await fetch(`${onUrl}/executions?vault=${VAULT}`)).status, 200);
  assert.equal((await fetch(`${onUrl}/executions/x`)).status, 404);
  assert.equal((await fetch(`${onUrl}/agents/${OWNER}/keys`)).status, 404);
  // A malformed escape is the caller's mistake (400), not a server error.
  for (const path of ["/agents/%ZZ", "/signatures/%ZZ"]) {
    const res = await fetch(`${onUrl}${path}`);
    assert.equal(res.status, 400, path);
    assert.deepEqual(await res.json(), { error: "the path has a malformed escape" });
  }
});

test("with the executor off its routes answer 503 with the reason", async () => {
  const res = await fetch(`${offUrl}/agents/${OWNER}`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "executor_off", reason: "AGENT_WALLET_MNEMONIC is not set" });
  assert.equal((await fetch(`${offUrl}/health`)).status, 200);
});

test("settings: off without the mnemonic or any factory; a chain without a factory is left out", () => {
  assert.deepEqual(loadExecutorSettings({}), { state: "off", reason: "AGENT_WALLET_MNEMONIC is not set" });
  const mnemonic = generateMnemonic(english);
  const none = loadExecutorSettings({ AGENT_WALLET_MNEMONIC: mnemonic });
  assert.equal(none.state, "off");
  const one = loadExecutorSettings({ AGENT_WALLET_MNEMONIC: mnemonic, HEDERA_VAULT_FACTORY: VAULT.toLowerCase() });
  assert.equal(one.state, "on");
  if (one.state !== "on") return;
  assert.equal(one.chains["hedera-testnet"]?.factory, VAULT);
  // Hedera testnet uses the official ERC-8004 Identity registry unless told otherwise.
  assert.equal(one.chains["hedera-testnet"]?.identityRegistry, "0x8004A818BFB912233c491871b3d84c89A494BD9e");
  assert.equal(one.chains["unichain-sepolia"], undefined);
  assert.deepEqual(one.off, [{ chain: "unichain-sepolia", reason: "UNICHAIN_VAULT_FACTORY is not set" }]);
  // A typo leaves that chain out, not the server.
  const typo = loadExecutorSettings({
    AGENT_WALLET_MNEMONIC: mnemonic,
    UNICHAIN_VAULT_FACTORY: "0x12",
    HEDERA_VAULT_FACTORY: VAULT,
    HEDERA_ERC8004_IDENTITY: `${VAULT}x`,
  });
  assert.deepEqual(typo, {
    state: "off",
    reason:
      "unichain-sepolia: UNICHAIN_VAULT_FACTORY is not an address; hedera-testnet: HEDERA_ERC8004_IDENTITY is not an address",
  });
  const half = loadExecutorSettingsOrOff({
    AGENT_WALLET_MNEMONIC: mnemonic,
    UNICHAIN_VAULT_FACTORY: "0x12",
    HEDERA_VAULT_FACTORY: VAULT,
  });
  assert.equal(half.state, "on");
  if (half.state === "on") {
    assert.deepEqual(Object.keys(half.chains), ["hedera-testnet"]);
    assert.deepEqual(half.off, [{ chain: "unichain-sepolia", reason: "UNICHAIN_VAULT_FACTORY is not an address" }]);
  }
  // A bad mnemonic turns the executor off with a reason that does not repeat it.
  assert.throws(() => loadExecutorSettings({ AGENT_WALLET_MNEMONIC: "not a mnemonic" }), /not a BIP-39/);
  const bad = loadExecutorSettingsOrOff({ AGENT_WALLET_MNEMONIC: "not a mnemonic", HEDERA_VAULT_FACTORY: VAULT });
  assert.equal(bad.state, "off");
  assert.match(bad.state === "off" ? bad.reason : "", /^AGENT_WALLET_MNEMONIC is not a BIP-39/);
  assert.doesNotMatch(JSON.stringify(bad), /not a mnemonic/);
});
