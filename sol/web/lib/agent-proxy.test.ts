import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentReadPath,
  agentRefreshPath,
  agentUrl,
  agentWritePath,
  forwardRead,
  forwardRefresh,
  forwardWrite,
  OWNER_CHECK_MISSING,
  REFRESH_GAP_MS,
} from "./agent-proxy.ts";

test("only the agent's read routes pass", () => {
  const vault = "J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y";
  assert.equal(agentReadPath(["health"]), "/health");
  assert.equal(agentReadPath(["vaults"]), "/vaults");
  assert.equal(agentReadPath(["vaults", vault]), `/vaults/${vault}`);
  assert.equal(agentReadPath(["vaults", vault, "meetings", "m-12"]), `/vaults/${vault}/meetings/m-12`);
  assert.equal(agentReadPath(["vaults", vault, "tiers"]), `/vaults/${vault}/tiers`);
  assert.equal(agentReadPath(["signatures", "s-1"]), "/signatures/s-1");
  assert.equal(agentReadPath(["vaults", vault, "tiers", "x"]), null);
  assert.equal(agentReadPath(["health", "x"]), null);
  assert.equal(agentReadPath(["pools"]), "/pools");
  assert.equal(agentReadPath(["pools", "sol-usdc"]), null);
  assert.equal(agentReadPath(["admin"]), null);
  assert.equal(agentReadPath(["vaults", vault, "chat"]), `/vaults/${vault}/chat`);
  assert.equal(agentReadPath(["vaults", vault, "chat", "chat_0b5e"]), `/vaults/${vault}/chat/chat_0b5e`);
  assert.equal(agentReadPath(["vaults", vault, "chat", "chat_0b5e", "x"]), null);
  assert.equal(agentReadPath(["vaults", vault, "ask"]), null);
  assert.equal(agentReadPath(["vaults", ".."]), null);
  assert.equal(agentReadPath(["vaults", "a?b"]), null);
});

test("the agent URL comes from SOL_AGENT_URL", () => {
  assert.equal(agentUrl({ SOL_AGENT_URL: "http://sol-agent:3431/" }), "http://sol-agent:3431");
  assert.equal(agentUrl({}), "http://127.0.0.1:3431");
});

test("passes the agent's answer through, and 502 when it is down", async () => {
  const ok = await forwardRead("/health", (async () => Response.json({ ok: true }, { status: 200 })) as typeof fetch);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  const down = await forwardRead("/health", (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch);
  assert.equal(down.status, 502);
});

test("writes: only the agent's two POSTs, with the admin token added on the server", async () => {
  const vault = "J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y";
  assert.equal(agentWritePath(["vaults", vault, "meetings"]), `/vaults/${vault}/meetings`);
  assert.equal(agentWritePath(["signatures", "s-1"]), "/signatures/s-1");
  assert.equal(agentWritePath(["vaults", vault]), null);
  assert.equal(agentWritePath(["vaults", vault, "tiers"]), null);
  assert.equal(agentWritePath(["vaults", vault, "ask"]), `/vaults/${vault}/ask`);
  assert.equal(agentWritePath(["vaults", vault, "ask", "x"]), null);
  assert.equal(agentWritePath(["vaults", vault, "chat"]), null);
  assert.equal(agentWritePath(["health"]), null);

  const page = (headers: Record<string, string>, body = "{}") =>
    new Request("http://sol.localhost/api/agent/signatures/s-1", { method: "POST", headers, body });
  const json = { origin: "http://sol.localhost", host: "sol.localhost", "content-type": "application/json" };
  const seen: Array<{ url: string; auth: string | null }> = [];
  const agent = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get("authorization") });
    return Response.json({ id: "s-1", status: "signed" });
  }) as unknown as typeof fetch;
  const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n", SOL_AGENT_URL: "http://sol-agent:3431" };

  const owner = async () => true;
  const ok = await forwardWrite("/signatures/s-1", page(json, '{"status":"signed"}'), env, agent, owner);
  assert.equal(ok.status, 200);
  assert.equal(seen[0]?.url, "http://sol-agent:3431/signatures/s-1");
  assert.equal(seen[0]?.auth, "Bearer t0k3n");
  // The token never comes back to the page.
  assert.ok(!(await ok.text()).includes("t0k3n"));

  assert.equal(
    (await forwardWrite("/signatures/s-1", page({ ...json, origin: "https://evil.example" }), env, agent, owner))
      .status,
    403,
  );
  assert.equal(
    (
      await forwardWrite(
        "/signatures/s-1",
        page({ origin: json.origin, host: json.host, "content-type": "text/plain" }),
        env,
        agent,
      )
    ).status,
    415,
  );
  assert.equal((await forwardWrite("/signatures/s-1", page(json, "x".repeat(5000)), env, agent, owner)).status, 413);
  assert.equal((await forwardWrite("/signatures/s-1", page(json), {}, agent, owner)).status, 503);
  assert.equal(seen.length, 1);
});

test("writes wait for the owner check: refused without one, and for anyone who is not the owner", async () => {
  const page = () =>
    new Request("http://sol.localhost/api/agent/vaults/v1/meetings", {
      method: "POST",
      headers: { origin: "http://sol.localhost", host: "sol.localhost", "content-type": "application/json" },
      body: "{}",
    });
  let sent = 0;
  const agent = (async () => {
    sent++;
    return Response.json({});
  }) as unknown as typeof fetch;
  const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n" };
  // A token on the web server alone does not open writes.
  const none = await forwardWrite("/vaults/v1/meetings", page(), env, agent);
  assert.equal(none.status, 501);
  assert.equal((await forwardWrite("/vaults/v1/meetings", page(), env, agent, OWNER_CHECK_MISSING)).status, 403);
  assert.equal((await forwardWrite("/vaults/v1/meetings", page(), env, agent, async () => false)).status, 403);
  assert.equal(sent, 0);
  // X-Forwarded-Host is not trusted for the origin test.
  const spoofed = new Request("http://sol.localhost/api/agent/vaults/v1/meetings", {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      host: "sol.localhost",
      "x-forwarded-host": "evil.example",
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal((await forwardWrite("/vaults/v1/meetings", spoofed, env, agent, async () => true)).status, 403);
});

test("a fresh transaction: same origin, an empty body, the admin token, and not twice in a moment", async () => {
  assert.equal(agentRefreshPath(["signatures", "s-1", "tx"]), "/signatures/s-1/tx");
  assert.equal(agentRefreshPath(["signatures", "s-1"]), null);
  assert.equal(agentRefreshPath(["signatures", "s-1", "tx", "x"]), null);
  assert.equal(agentRefreshPath(["vaults", "v1", "tx"]), null);
  assert.equal(agentRefreshPath(["signatures", "..", "tx"]), null);
  // Not one of the owner-checked writes.
  assert.equal(agentWritePath(["signatures", "s-1", "tx"]), null);

  const json = { origin: "http://sol.localhost", host: "sol.localhost", "content-type": "application/json" };
  const page = (headers: Record<string, string>, body = "{}") =>
    new Request("http://sol.localhost/api/agent/signatures/s-1/tx", { method: "POST", headers, body });
  const seen: Array<{ url: string; auth: string | null; body: string }> = [];
  const agent = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return Response.json({ id: "s-1", transaction: "AQ==" });
  }) as unknown as typeof fetch;
  const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n", SOL_AGENT_URL: "http://sol-agent:3431" };
  const times = new Map<string, number>();
  const at = (now: number, headers = json, body = "{}") =>
    forwardRefresh("/signatures/s-1/tx", page(headers, body), env, agent, now, times);

  const ok = await at(1_000);
  assert.equal(ok.status, 200);
  assert.deepEqual(seen[0], { url: "http://sol-agent:3431/signatures/s-1/tx", auth: "Bearer t0k3n", body: "{}" });
  assert.ok(!(await ok.text()).includes("t0k3n"));
  assert.equal((await at(1_000 + REFRESH_GAP_MS - 1)).status, 429);
  assert.equal((await at(1_000 + REFRESH_GAP_MS)).status, 200);

  assert.equal((await at(99_000, { ...json, origin: "https://evil.example" })).status, 403);
  assert.equal((await at(99_000, { ...json, "content-type": "text/plain" })).status, 415);
  assert.equal((await at(99_000, json, '{"status":"signed"}')).status, 400);
  assert.equal((await forwardRefresh("/signatures/s-1/tx", page(json), {}, agent, 199_000, times)).status, 503);
  assert.equal(seen.length, 2);
});
