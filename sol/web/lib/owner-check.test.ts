import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import bs58 from "bs58";
import { forwardWrite } from "./agent-proxy.ts";
import {
  agentLookups,
  bodyHash,
  DEFAULT_SITE_HOSTS,
  sessionOwnerCheck,
  siteAllowed,
  siteHosts,
  vaultOwnerCheck,
  walletOwnerCheck,
} from "./owner-check.ts";
import {
  encodeSession,
  OWNER_HEADER,
  type OwnerSession,
  ownerMessage,
  SESSION_HEADER,
  SESSION_SECONDS,
  SIGNATURE_HEADER,
  SIGNED_AT_HEADER,
  sessionMessage,
} from "./owner-message.ts";

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return {
    address: bs58.encode(raw),
    sign: (message: string) => bs58.encode(sign(null, Buffer.from(message), privateKey)),
  };
}

const owner = wallet();
const stranger = wallet();
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const VAULT = "Vau1t11111111111111111111111111111111111111";

const lookups = {
  vaultOf: async (path: string) =>
    path === `/vaults/${VAULT}/meetings` || path === "/signatures/req-1" ? VAULT : null,
  ownerOf: async (vault: string) => (vault === VAULT ? owner.address : null),
};

function request(
  path: string,
  body: string,
  o: { by?: ReturnType<typeof wallet>; as?: string; at?: number; tamper?: string } = {},
): Request {
  const by = o.by ?? owner;
  const signedAt = new Date(o.at ?? NOW - 5000).toISOString();
  const signature = by.sign(ownerMessage(path, bodyHash(o.tamper ?? body), signedAt));
  return new Request(`http://web.test/api/agent${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://web.test",
      host: "web.test",
      [OWNER_HEADER]: o.as ?? by.address,
      [SIGNED_AT_HEADER]: signedAt,
      [SIGNATURE_HEADER]: signature,
    },
    body,
  });
}

const check = () => walletOwnerCheck(lookups, () => NOW);
const meetings = `/vaults/${VAULT}/meetings`;
const BODY = JSON.stringify({ reason: "owner" });

describe("walletOwnerCheck", () => {
  it("lets the vault's owner through with a fresh signature over this write", async () => {
    assert.equal(await check()(request(meetings, BODY), meetings, BODY), true);
    const answer = JSON.stringify({ status: "rejected" });
    assert.equal(await check()(request("/signatures/req-1", answer), "/signatures/req-1", answer), true);
  });

  it("refuses anyone else, even with a valid signature of their own", async () => {
    assert.equal(await check()(request(meetings, BODY, { by: stranger }), meetings, BODY), false);
  });

  it("refuses a signature that claims the owner's address but was made by another key", async () => {
    assert.equal(await check()(request(meetings, BODY, { by: stranger, as: owner.address }), meetings, BODY), false);
  });

  it("refuses a signature over a different body or another path", async () => {
    assert.equal(await check()(request(meetings, BODY, { tamper: "{}" }), meetings, BODY), false);
    const other = "/signatures/req-1";
    const req = request(meetings, BODY);
    assert.equal(await check()(req, other, BODY), false);
  });

  it("refuses an old or future-dated signature", async () => {
    assert.equal(await check()(request(meetings, BODY, { at: NOW - 121_000 }), meetings, BODY), false);
    assert.equal(await check()(request(meetings, BODY, { at: NOW + 60_000 }), meetings, BODY), false);
  });

  it("refuses the same signed request a second time", async () => {
    const once = check();
    const req = request(meetings, BODY);
    assert.equal(await once(req, meetings, BODY), true);
    assert.equal(await once(req.clone(), meetings, BODY), false);
  });

  it("lets only one of two copies sent at the same time through", async () => {
    const once = check();
    const req = request(meetings, BODY);
    const results = await Promise.all([once(req, meetings, BODY), once(req.clone(), meetings, BODY)]);
    assert.deepEqual(results.sort(), [false, true]);
  });

  it("refuses when the agent does not know the vault or the headers are missing", async () => {
    const path = "/vaults/Unknown1111111111111111111111111111111111111/meetings";
    assert.equal(await check()(request(path, BODY), path, BODY), false);
    const bare = new Request("http://web.test/x", { method: "POST", body: BODY });
    assert.equal(await check()(bare, meetings, BODY), false);
  });
});

describe("forwardWrite with the owner check", () => {
  const env = { SOL_AGENT_ADMIN_TOKEN: "t", SOL_AGENT_URL: "http://agent.test" };
  const agent: typeof fetch = async () => Response.json({ ok: true });

  it("passes the owner's write on to the agent and refuses a stranger's with 403", async () => {
    const ok = await forwardWrite(meetings, request(meetings, BODY), env, agent, check());
    assert.equal(ok.status, 200);
    const no = await forwardWrite(meetings, request(meetings, BODY, { by: stranger }), env, agent, check());
    assert.equal(no.status, 403);
  });
});

describe("sessionOwnerCheck (the chat's way in, DES-1015)", () => {
  const ask = `/vaults/${VAULT}/ask`;
  const issued = Math.floor(NOW / 1000) - 60;
  const signed = (o: Partial<OwnerSession> & { by?: ReturnType<typeof wallet> } = {}) => {
    const by = o.by ?? owner;
    const session: OwnerSession = {
      site: "web.test",
      vault: VAULT,
      owner: by.address,
      issuedAt: issued,
      expiresAt: issued + SESSION_SECONDS,
      ...o,
    };
    delete (session as { by?: unknown }).by;
    return { ...session, signature: by.sign(sessionMessage(session)) };
  };
  const chat = (header: string | null, host = "web.test", body = "{}") =>
    new Request(`http://${host}/api/agent${ask}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: `http://${host}`,
        host,
        ...(header === null ? {} : { [SESSION_HEADER]: header }),
      },
      body,
    });
  // This web app's own hosts as the tests serve it (SOL_SITE_HOSTS on a server).
  const SITES = ["web.test"];
  const check = sessionOwnerCheck(lookups.ownerOf, () => NOW, SITES);

  it("lets the owner's session for this site and vault through, line after line", async () => {
    const header = encodeSession(signed());
    assert.equal(await check(chat(header), ask, "{}"), true);
    assert.equal(await check(chat(header), ask, '{"text":"and again"}'), true);
  });

  it("asks for a session when there is none, or the header is not one", async () => {
    assert.equal(await check(chat(null), ask, "{}"), "unsigned");
    assert.equal(await check(chat("not!base64"), ask, "{}"), "unsigned");
    assert.equal(await check(chat(btoa('{"site":"web.test"}')), ask, "{}"), "unsigned");
  });

  it("refuses a stranger, another vault's session, and a changed field", async () => {
    // Signed by a stranger as itself: valid, but not the vault's owner.
    assert.equal(await check(chat(encodeSession(signed({ by: stranger }))), ask, "{}"), false);
    // Signed by a stranger, claiming to be the owner.
    const claimed = { ...signed({ by: stranger }), owner: owner.address };
    assert.equal(await check(chat(encodeSession(claimed)), ask, "{}"), false);
    const other = "Anothervau1t111111111111111111111111111111";
    assert.equal(await check(chat(encodeSession(signed({ vault: other }))), ask, "{}"), false);
    // A session stretched past its signed end.
    const stretched = { ...signed(), expiresAt: issued + SESSION_SECONDS - 1 };
    assert.equal(await check(chat(encodeSession(stretched)), ask, "{}"), false);
  });

  it("takes the site from its own hosts, never from the request's Host header (DES-1019)", async () => {
    // The owner signed a session on another site; sent here with Host set to that site, it used to pass.
    const elsewhere = encodeSession(signed({ site: "evil.test" }));
    assert.equal(await check(chat(elsewhere, "evil.test"), ask, "{}"), false);
    assert.equal(await check(chat(elsewhere), ask, "{}"), false);
    // A session for this site passes whatever Host the request names (a proxy may rewrite it).
    assert.equal(await check(chat(encodeSession(signed()), "evil.test"), ask, "{}"), true);
    // A port belongs to the site only when the host is listed with one.
    const local = sessionOwnerCheck(lookups.ownerOf, () => NOW, ["localhost", "web.test:8443"]);
    assert.equal(await local(chat(encodeSession(signed({ site: "localhost:3471" }))), ask, "{}"), true);
    assert.equal(await local(chat(encodeSession(signed({ site: "web.test:8443" }))), ask, "{}"), true);
    assert.equal(await local(chat(encodeSession(signed({ site: "web.test" }))), ask, "{}"), false);
    assert.equal(await local(chat(encodeSession(signed({ site: "web.test:8444" }))), ask, "{}"), false);
    // The default hosts: the production site and local development, nothing else.
    const byDefault = sessionOwnerCheck(lookups.ownerOf, () => NOW, siteHosts({}));
    assert.equal(await byDefault(chat(encodeSession(signed({ site: "sol.familiar.despell.io" }))), ask, "{}"), true);
    assert.equal(await byDefault(chat(encodeSession(signed({ site: "127.0.0.1:3411" }))), ask, "{}"), true);
    assert.equal(await byDefault(chat(encodeSession(signed()), "web.test"), ask, "{}"), false);
  });

  it("refuses a session that ended, starts later, or runs past an hour", async () => {
    const ended = signed({ issuedAt: issued - SESSION_SECONDS, expiresAt: Math.floor(NOW / 1000) - 1 });
    assert.equal(await check(chat(encodeSession(ended)), ask, "{}"), false);
    const later = signed({ issuedAt: Math.floor(NOW / 1000) + 600, expiresAt: Math.floor(NOW / 1000) + 1200 });
    assert.equal(await check(chat(encodeSession(later)), ask, "{}"), false);
    const long = signed({ expiresAt: issued + SESSION_SECONDS + 1 });
    assert.equal(await check(chat(encodeSession(long)), ask, "{}"), false);
  });

  it("opens only the chat: other writes still need a signature over that one write", async () => {
    const both = vaultOwnerCheck(lookups, () => NOW, SITES);
    const header = encodeSession(signed());
    assert.equal(await both(chat(header), ask, "{}"), true);
    const withSession = new Request(`http://web.test/api/agent${meetings}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://web.test",
        host: "web.test",
        [SESSION_HEADER]: header,
      },
      body: BODY,
    });
    assert.equal(await both(withSession, meetings, BODY), false);
    assert.equal(await both(request(meetings, BODY), meetings, BODY), true);
    // A per-write signature does not open the chat.
    assert.equal(await both(request(ask, "{}"), ask, "{}"), "unsigned");
  });

  it("through the proxy: 401 without a session, 403 for a refused one, the agent never sees the header", async () => {
    const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n", SOL_AGENT_URL: "http://sol-agent:3431" };
    const seen: Array<string | null> = [];
    const agent = (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get(SESSION_HEADER));
      return Response.json({ id: "chat_1", status: "answered" });
    }) as unknown as typeof fetch;
    assert.equal((await forwardWrite(ask, chat(null), env, agent, check)).status, 401);
    assert.equal(
      (await forwardWrite(ask, chat(encodeSession(signed({ by: stranger }))), env, agent, check)).status,
      403,
    );
    assert.equal(seen.length, 0);
    assert.equal((await forwardWrite(ask, chat(encodeSession(signed())), env, agent, check)).status, 200);
    assert.deepEqual(seen, [null]);
  });

  it("a session opens every chat line, the ones the agent acts on too (move, lower), with the body unchanged", async () => {
    // As asked of DES-1015: one signature, then no Phantom window per chat line until the session ends. The agent
    // sorts the line (DES-1014): a move opens a meeting within the vault's tiers and limits, a lower only takes
    // autonomy away, a raise only files a request for the owner to sign. Meetings, goals and signature answers on
    // their own paths still need a signature over that one write (above).
    const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n", SOL_AGENT_URL: "http://sol-agent:3431" };
    const bodies: string[] = [];
    const agent = (async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({ id: "chat_2", status: "running" }, { status: 202 });
    }) as unknown as typeof fetch;
    const header = encodeSession(signed());
    const lines = [
      JSON.stringify({ text: "Move it now", move: true }),
      JSON.stringify({ text: "Lower the hedge tier", lower: { job: "hedge", tier: 0 } }),
    ];
    for (const body of lines) {
      const res = await forwardWrite(ask, chat(header, "web.test", body), env, agent, check);
      assert.equal(res.status, 202);
    }
    assert.deepEqual(bodies, lines);
  });

  it("503 when the agent cannot say who owns the vault: the session is not refused and nothing is sent", async () => {
    const down = sessionOwnerCheck(
      async () => "unavailable",
      () => NOW,
      SITES,
    );
    const header = encodeSession(signed());
    assert.equal(await down(chat(header), ask, "{}"), "unavailable");
    // The per-write signature check says the same, so a good signature is not spent as a stranger's.
    const wallets = walletOwnerCheck({ ...lookups, ownerOf: async () => "unavailable" }, () => NOW);
    assert.equal(await wallets(request(meetings, BODY), meetings, BODY), "unavailable");
    const env = { SOL_AGENT_ADMIN_TOKEN: "t0k3n", SOL_AGENT_URL: "http://sol-agent:3431" };
    let calls = 0;
    const agent = (async () => {
      calls += 1;
      return Response.json({});
    }) as unknown as typeof fetch;
    const res = await forwardWrite(ask, chat(header), env, agent, down);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, "owner_unavailable");
    assert.equal(calls, 0);
  });
});

describe("agentLookups", () => {
  const answering = (r: Response | Error) =>
    (async () => {
      if (r instanceof Error) throw r;
      return r;
    }) as unknown as typeof fetch;

  it("reads the owner, null for no such vault, unavailable when the agent cannot be read", async () => {
    assert.equal(await agentLookups(answering(Response.json({ owner: owner.address }))).ownerOf(VAULT), owner.address);
    assert.equal(await agentLookups(answering(Response.json({ owner: null }))).ownerOf(VAULT), null);
    assert.equal(
      await agentLookups(answering(Response.json({ error: "no such vault" }, { status: 404 }))).ownerOf(VAULT),
      null,
    );
    assert.equal(await agentLookups(answering(Response.json({}, { status: 500 }))).ownerOf(VAULT), "unavailable");
    assert.equal(await agentLookups(answering(new Response("<html>", { status: 200 }))).ownerOf(VAULT), "unavailable");
    assert.equal(await agentLookups(answering(new Error("ECONNREFUSED"))).ownerOf(VAULT), "unavailable");
  });

  it("vaultOf reads a signature request's vault the same way, and the signature check passes unavailable on", async () => {
    const read = (r: Response | Error) => agentLookups(answering(r)).vaultOf("/signatures/req-1");
    assert.equal(await read(Response.json({ vault: VAULT })), VAULT);
    assert.equal(await read(Response.json({ error: "no such request" }, { status: 404 })), null);
    assert.equal(await read(Response.json({}, { status: 502 })), "unavailable");
    assert.equal(await read(new Error("timeout")), "unavailable");
    const path = "/signatures/req-1";
    const body = JSON.stringify({ approve: true });
    const down = walletOwnerCheck({ ...lookups, vaultOf: async () => "unavailable" }, () => NOW);
    assert.equal(await down(request(path, body), path, body), "unavailable");
  });
});

describe("siteHosts and siteAllowed (SOL_SITE_HOSTS, DES-1019)", () => {
  const read = (value: string | undefined) => {
    const warnings: string[] = [];
    const hosts = siteHosts(value === undefined ? {} : { SOL_SITE_HOSTS: value }, (m) => warnings.push(m));
    return { hosts, warnings };
  };

  it("reads one comma-separated setting, the defaults when it is unset or blank", () => {
    assert.deepEqual(read(undefined), { hosts: [...DEFAULT_SITE_HOSTS], warnings: [] });
    assert.deepEqual(read("  "), { hosts: [...DEFAULT_SITE_HOSTS], warnings: [] });
    assert.deepEqual(read(" Sol.Example.com , localhost:3000 ,"), {
      hosts: ["sol.example.com", "localhost:3000"],
      warnings: [],
    });
  });

  it("leaves out what is not a host and says so, closing every chat when nothing is left", () => {
    const some = read("sol.example.com, https://sol.example.com/");
    assert.deepEqual(some.hosts, ["sol.example.com"]);
    assert.equal(some.warnings.length, 1);
    assert.match(some.warnings[0] ?? "", /left out https:\/\/sol\.example\.com\//);
    // Set but with nothing well-formed: no host at all, so no chat session passes (not the defaults).
    const none = read("https://sol.example.com/, *");
    assert.deepEqual(none.hosts, []);
    assert.equal(none.warnings.length, 2);
    assert.match(none.warnings[1] ?? "", /every chat session is refused/);
  });

  it("matches a port only as listed; a local name without one on any port, any other host on the default one", () => {
    const hosts = ["sol.familiar.despell.io", "sol.localhost", "localhost", "127.0.0.1:3411", "web.test:8443"];
    assert.equal(siteAllowed("sol.familiar.despell.io", hosts), true);
    // Another port is another origin: not the public site.
    assert.equal(siteAllowed("sol.familiar.despell.io:8443", hosts), false);
    assert.equal(siteAllowed("localhost:3471", hosts), true);
    assert.equal(siteAllowed("localhost", hosts), true);
    assert.equal(siteAllowed("sol.localhost:3000", hosts), true);
    assert.equal(siteAllowed("evil.localhost:3000", hosts), false);
    assert.equal(siteAllowed("127.0.0.1:3411", hosts), true);
    assert.equal(siteAllowed("127.0.0.1:3412", hosts), false);
    assert.equal(siteAllowed("127.0.0.1", hosts), false);
    assert.equal(siteAllowed("web.test:8443", hosts), true);
    assert.equal(siteAllowed("web.test", hosts), false);
    assert.equal(siteAllowed("evil.sol.familiar.despell.io", hosts), false);
    assert.equal(siteAllowed("sol.familiar.despell.io.evil.test", hosts), false);
    assert.equal(siteAllowed("evil.test", []), false);
  });

  it("on the VM (compose.vm.yaml) takes the public site only", () => {
    const { hosts } = read("sol.familiar.despell.io");
    assert.equal(siteAllowed("sol.familiar.despell.io", hosts), true);
    assert.equal(siteAllowed("localhost:3411", hosts), false);
    assert.equal(siteAllowed("127.0.0.1:3411", hosts), false);
  });
});
