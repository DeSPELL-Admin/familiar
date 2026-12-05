import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  type ChainKey,
  encodeOwnerSession,
  type Hex,
  newOwnerSession,
  OWNER_SESSION_HEADER,
  type OwnerSession,
  ownerSessionTypedData,
} from "@familiar/shared";
import { BaseError } from "viem";
import {
  english,
  generateMnemonic,
  generatePrivateKey,
  type PrivateKeyAccount,
  privateKeyToAccount,
} from "viem/accounts";
import { createHttpServer } from "../http.ts";
import { loadExecutorSettings, loadExecutorSettingsOrOff } from "./config.ts";
import type { AgentStatus, OwnerMovePlan, OwnerMoveResult, SignatureRequestRecord } from "./executor.ts";
import type { AgentIdentity } from "./identity.ts";
import type { ExecutorView } from "./routes.ts";

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const OWNER: Hex = owner.address;
const AGENT: Hex = "0x2222222222222222222222222222222222222222";
const VAULT: Hex = "0x3333333333333333333333333333333333333333";
/** The stranger's own vault; and an address whose owner the chain cannot be asked for. */
const STRANGER_VAULT: Hex = "0x4444444444444444444444444444444444444444";
const UNREADABLE_VAULT: Hex = "0x5555555555555555555555555555555555555555";
/** The owner's second vault. */
const OWNERS_OTHER_VAULT: Hex = "0x6666666666666666666666666666666666666666";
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
/** A second move request, for reject and fit. */
const other = { ...request, id: "sig_2" } as SignatureRequestRecord;
/** A third, whose fit meets a chain that does not answer. */
const flaky = { ...request, id: "sig_3" } as SignatureRequestRecord;
/** A fourth, made for the vault's owner before `OWNER` (the chain now says `OWNER` owns it). */
const formerOwners = { ...request, id: "sig_4", owner: stranger.address } as SignatureRequestRecord;
const requests = () => [request, other, flaky, formerOwners];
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
  vaultOwner: async (chain, vault) => {
    calls.push(`owner of ${chain} ${vault}`);
    if (vault === UNREADABLE_VAULT) throw new Error("HTTP request failed\nURL: https://rpc.example/key");
    if (vault === VAULT || vault === OWNERS_OTHER_VAULT) return OWNER;
    return vault === STRANGER_VAULT ? stranger.address : null;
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
    if (id === "sig_3") throw new BaseError("The request took too long to respond.", { details: "timeout" });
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
  ownerMovePlan: async (chain, vault, to) => {
    calls.push(`plan ${chain} ${vault} ${to ? `${to.tickLower}..${to.tickUpper}` : "now"}`);
    return { to, alone: true } as unknown as OwnerMovePlan;
  },
  ownerMove: async (chain, vault, to): Promise<OwnerMoveResult> => {
    calls.push(`move ${chain} ${vault} ${to.tickLower}..${to.tickUpper}`);
    if (to.tickLower === -60) throw new Error("that is the vault's range now; nothing to move");
    return { via: "signature", request };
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

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

/** An owner's session header, signed by `by` (the session's owner unless told otherwise). */
async function sessionHeader(over: Partial<OwnerSession> = {}, by: PrivateKeyAccount = owner) {
  const session = { ...newOwnerSession(by.address, "hedera-testnet", VAULT), ...over };
  const signature = await by.signTypedData(ownerSessionTypedData(session));
  return { [OWNER_SESSION_HEADER]: encodeOwnerSession({ ...session, signature }) };
}

test("an owner's agent wallet is looked up by address", async () => {
  const res = await fetch(`${onUrl}/agents/${OWNER.toLowerCase()}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as AgentStatus;
  assert.equal(body.owner, OWNER);
  assert.equal(body.agent, AGENT);
  assert.equal((await fetch(`${onUrl}/agents/0x1234`)).status, 400);
});

test("registration runs on every chain unless one is named, and reports each chain's error without RPC details", async () => {
  const session = await sessionHeader();
  calls.length = 0;
  const all = await post(`${onUrl}/agents/${OWNER}/identity`, {}, session);
  assert.equal(all.status, 200);
  const body = (await all.json()) as { identities: AgentIdentity[]; errors: { chain: string; error: string }[] };
  assert.deepEqual(
    body.identities.map((i) => i.agentId),
    ["7"],
  );
  assert.deepEqual(body.errors, [{ chain: "hedera-testnet", error: "the agent wallet holds 0 HBAR" }]);
  assert.deepEqual(calls, [
    `owner of hedera-testnet ${VAULT}`,
    `register unichain-sepolia ${OWNER}`,
    `register hedera-testnet ${OWNER}`,
  ]);
  assert.equal((await post(`${onUrl}/agents/${OWNER}/identity`, { chain: "hedera-testnet" }, session)).status, 409);
  assert.equal((await post(`${onUrl}/agents/${OWNER}/identity`, { chain: "mainnet" }, session)).status, 400);
});

test("registration spends the agent wallet's gas, so it needs the owner's session for one of their vaults", async () => {
  calls.length = 0;
  const url = `${onUrl}/agents/${OWNER}/identity`;
  const refused = async (headers: Record<string, string>, status: number, error: RegExp) => {
    const res = await post(url, {}, headers);
    assert.equal(res.status, status);
    assert.match(((await res.json()) as { error: string }).error, error);
  };
  await refused({}, 401, /x-familiar-session header is missing/);
  await refused({ [OWNER_SESSION_HEADER]: "not a session" }, 401, /not one base64url session/);
  // Signed by someone else for the owner's vault, or by its owner for a vault they do not own.
  await refused(await sessionHeader({ owner: OWNER }, stranger), 403, /not signed by its owner/);
  await refused(await sessionHeader({ vault: STRANGER_VAULT }), 403, /does not own the vault/);
  await refused(await sessionHeader({ vault: AGENT }), 403, /does not own the vault/);
  // The stranger's good session for their own vault does not reach the owner's agent wallet.
  await refused(
    await sessionHeader({ vault: STRANGER_VAULT }, stranger),
    403,
    /the session is 0x[0-9a-fA-F]{40}'s, not/,
  );
  const day = 86_400_000;
  await refused(await sessionHeader(newOwnerSession(OWNER, "hedera-testnet", VAULT, Date.now() - day)), 403, /expired/);
  assert.ok(!calls.some((c) => c.startsWith("register")), "nothing registered");
  // The chain cannot be asked: a server-side failure, with the RPC's address masked.
  const unreadable = await post(url, {}, await sessionHeader({ vault: UNREADABLE_VAULT }));
  assert.equal(unreadable.status, 502);
  assert.deepEqual(await unreadable.json(), { error: "HTTP request failed" });
  assert.ok(!calls.some((c) => c.startsWith("register")), "nothing registered");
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

test("rejecting and shrinking to fit answer for the owner, so they need the owner's session for the request's vault", async () => {
  calls.length = 0;
  const TO = { tickLower: -60, tickUpper: 60 };
  const routes = [
    ["GET", "fit"],
    ["POST", "fit"],
    ["POST", "reject"],
  ] as const;
  const refused = async (headers: Record<string, string>, status: number, error: RegExp, id = "sig_2") => {
    for (const [method, action] of routes) {
      const url = `${onUrl}/signatures/${id}/${action}`;
      const res = method === "GET" ? await fetch(url, { headers }) : await post(url, { to: TO }, headers);
      assert.equal(res.status, status, `${method} ${action}`);
      assert.match(((await res.json()) as { error: string }).error, error, `${method} ${action}`);
    }
  };
  await refused({}, 401, /x-familiar-session header is missing/);
  // The session comes first: a body the route would refuse (400) is not looked at without one.
  assert.equal((await post(`${onUrl}/signatures/sig_2/fit`, { to: { tickLower: 1, tickUpper: 1 } })).status, 401);
  await refused(await sessionHeader({ owner: OWNER, chain: "unichain-sepolia" }, stranger), 403, /not signed by/);
  // The stranger's good session for their own vault does not answer for the owner's.
  await refused(
    await sessionHeader({ chain: "unichain-sepolia", vault: STRANGER_VAULT }, stranger),
    403,
    new RegExp(`the session is for unichain-sepolia ${STRANGER_VAULT}, not this request's unichain-sepolia ${VAULT}`),
  );
  // The owner's session for their other vault, or for the same vault address on another chain, is not this vault.
  await refused(
    await sessionHeader({ chain: "unichain-sepolia", vault: OWNERS_OTHER_VAULT }),
    403,
    new RegExp(`the session is for unichain-sepolia ${OWNERS_OTHER_VAULT}, not`),
  );
  await refused(await sessionHeader({ chain: "hedera-testnet" }), 403, /the session is for hedera-testnet/);
  // A request made for the vault's earlier owner is not answered by its owner now.
  await refused(
    await sessionHeader({ chain: "unichain-sepolia" }),
    403,
    new RegExp(`the request is ${stranger.address}'s, not ${OWNER}'s`),
    "sig_4",
  );
  assert.ok(
    calls.every((c) => c.startsWith("owner of ")),
    `the executor was not asked: ${calls.join(", ")}`,
  );
  assert.equal(other.status, "pending");
  assert.equal(formerOwners.status, "pending");
});

test("the owner rejects a request or takes the shrunk move; each answers once", async () => {
  const session = await sessionHeader({ chain: "unichain-sepolia" });
  calls.length = 0;
  const fit = await fetch(`${onUrl}/signatures/sig_2/fit`, { headers: session });
  assert.equal(fit.status, 200);
  assert.deepEqual(await fit.json(), { fit: null, reason: "the wait between moves has 30 s left" });
  for (const to of [undefined, { tickLower: 10, tickUpper: 10 }, { tickLower: 1.5, tickUpper: 20 }]) {
    assert.equal((await post(`${onUrl}/signatures/sig_2/fit`, { to }, session)).status, 400, JSON.stringify(to));
  }
  const taken = await post(`${onUrl}/signatures/sig_2/fit`, { to: { tickLower: -60, tickUpper: 60 } }, session);
  assert.equal(taken.status, 200);
  assert.equal(((await taken.json()) as SignatureRequestRecord).via, "alone");
  const late = await post(`${onUrl}/signatures/sig_2/reject`, {}, session);
  assert.equal(late.status, 409);
  assert.deepEqual(await late.json(), { error: "the request is sent" });
  assert.equal((await post(`${onUrl}/signatures/sig_404/reject`, {}, session)).status, 404);
  assert.deepEqual(
    calls.filter((c) => !c.startsWith("owner of ")),
    ["fit? sig_2", "fit sig_2 -60..60", "reject sig_2"],
  );
});

test("a refusal is a 409 with its reason; a chain that does not answer is a 502, so the owner may try again", async () => {
  const res = await fetch(`${onUrl}/signatures/sig_3/fit`, {
    headers: await sessionHeader({ chain: "unichain-sepolia" }),
  });
  assert.equal(res.status, 502);
  assert.match(((await res.json()) as { error: string }).error, /^the chain did not answer: The request took too long/);
});

test("the owner's own range: plan and move only with the owner's session for that vault", async () => {
  const mine = await sessionHeader();
  const plan = (q: string, headers: Record<string, string> = {}) => fetch(`${onUrl}/moves/plan?${q}`, { headers });
  const q = `chain=hedera-testnet&vault=${VAULT}`;

  calls.length = 0;
  assert.equal((await plan(q)).status, 401, "no session");
  assert.equal((await plan(`chain=hedera-testnet&vault=${OWNERS_OTHER_VAULT}`, mine)).status, 403, "another vault");
  assert.equal((await plan(`chain=unichain-sepolia&vault=${VAULT}`, mine)).status, 403, "another chain");
  assert.equal((await plan(`${q}&tickLower=60&tickUpper=60`, mine)).status, 400, "lower not below upper");
  assert.equal((await plan(`${q}&tickLower=1.5&tickUpper=60`, mine)).status, 400, "not whole ticks");
  assert.equal((await plan(`${q}&tickLower=60`, mine)).status, 400, "one edge only");
  assert.equal((await plan(`${q}&tickLower=-60`, mine)).status, 400, "one edge only, below 0");
  assert.equal((await plan(`${q}&tickUpper=60`, mine)).status, 400, "the other edge only");
  assert.equal((await plan(`${q}&tickLower=&tickUpper=60`, mine)).status, 400, "an empty edge is not 0");
  assert.equal((await plan(`${q}&tickLower=-6e1&tickUpper=60`, mine)).status, 400, "whole numbers as written");
  assert.equal((await plan(`chain=base&vault=${VAULT}`, mine)).status, 400);
  assert.ok(!calls.some((c) => c.startsWith("plan")), "nothing planned for a refused request");

  const now = await plan(q, mine);
  assert.equal(now.status, 200);
  assert.deepEqual(((await now.json()) as OwnerMovePlan).to, null);
  assert.equal((await plan(`${q}&tickLower=-120&tickUpper=120`, mine)).status, 200);
  assert.deepEqual(
    calls.filter((c) => c.startsWith("plan")),
    [`plan hedera-testnet ${VAULT} now`, `plan hedera-testnet ${VAULT} -120..120`],
  );

  const body = { chain: "hedera-testnet", vault: VAULT, to: { tickLower: -120, tickUpper: 120 } };
  calls.length = 0;
  assert.equal((await post(`${onUrl}/moves`, body)).status, 401);
  assert.equal((await post(`${onUrl}/moves`, body, await sessionHeader({}, stranger))).status, 403, "not the owner");
  assert.equal((await post(`${onUrl}/moves`, { ...body, to: { tickLower: 5 } }, mine)).status, 400);
  assert.equal((await post(`${onUrl}/moves`, { ...body, vault: "0x12" }, mine)).status, 400);
  assert.ok(!calls.some((c) => c.startsWith("move")), "nothing moved for a refused request");
  const moved = await post(`${onUrl}/moves`, body, mine);
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as OwnerMoveResult).via, "signature");
  const same = await post(`${onUrl}/moves`, { ...body, to: { tickLower: -60, tickUpper: 60 } }, mine);
  assert.equal(same.status, 409, "the executor's refusal");
  assert.match(((await same.json()) as { error: string }).error, /nothing to move/);
});

test("executions are listed; other paths under the executor's roots are 404", async () => {
  assert.equal((await fetch(`${onUrl}/executions?vault=${VAULT}`)).status, 200);
  assert.equal((await fetch(`${onUrl}/executions/x`)).status, 404);
  // Requests come from the council only; a tier raise is the scorer's (/scorer/raise).
  assert.equal((await post(`${onUrl}/signatures`, { kind: "raise-tier" })).status, 404);
  assert.equal((await post(`${onUrl}/signatures/sig_1/tier`, { txHash: `0x${"cd".repeat(32)}` })).status, 404);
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
