import assert from "node:assert/strict";
import { test } from "node:test";
import { DEPLOYMENTS } from "./onchain.ts";
import { readTokenBalances } from "./token-balances.ts";

const OWNER = "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee";
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;

test("reads both balances in one batch from the chain's public RPC, in screen units", async () => {
  const seen: { url: string; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; params: [{ to: string }] }[];
    seen.push({ url, body });
    // Answer out of order: the ids say which token each result is for.
    return new Response(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: word(2_500n * 10n ** 17n) },
        { jsonrpc: "2.0", id: 0, result: word(12n * 10n ** 18n) },
      ]),
    );
  }) as unknown as typeof fetch;
  const d = DEPLOYMENTS["hbar-usdc"];
  assert.deepEqual(await readTokenBalances(d, OWNER, fetcher), [12, 250]);
  assert.equal(seen[0]?.url, "https://testnet.hashio.io/api");
  const calls = seen[0]?.body as { params: [{ to: string }] }[];
  assert.deepEqual(
    calls.map((c) => c.params[0].to),
    [d.baseToken, d.quoteToken],
  );
});

test("an RPC error or a missing result rejects (the card then says it couldn't read the balance)", async () => {
  const d = DEPLOYMENTS["eth-usdc"];
  const failing = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
  await assert.rejects(readTokenBalances(d, OWNER, failing), /502/);
  const partial = (async () =>
    new Response(
      JSON.stringify([
        { id: 0, result: word(1n) },
        { id: 1, error: { code: -32000, message: "x" } },
      ]),
    )) as unknown as typeof fetch;
  await assert.rejects(readTokenBalances(d, OWNER, partial), /did not return a balance/);
});
