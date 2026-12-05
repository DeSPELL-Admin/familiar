import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, type Hex, parseUnits } from "viem";
import { DEPLOYMENTS } from "./onchain.ts";
import {
  DEPOSITED_TOPIC,
  type Flow,
  flowsFrom,
  type PositionRead,
  rangeStatus,
  readVaultLogs,
  summarize,
  WITHDRAWN_TOPIC,
} from "./position-read.ts";

const eth = DEPLOYMENTS["eth-usdc"]; // base is token0
const hbar = DEPLOYMENTS["hbar-usdc"]; // base is token1
const VAULT: Hex = "0x00000000000000000000000000000000000000aa";
const e18 = (n: string) => parseUnits(n, 18);
const two = (a: bigint, b: bigint) => encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [a, b]);
const three = (s: bigint, a: bigint, b: bigint) =>
  encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [s, a, b]);

test("the event topics are the vault's Deposited and Withdrawn", () => {
  // Seen on the Unichain Sepolia and Hedera testnet vaults' logs.
  assert.equal(DEPOSITED_TOPIC, "0x06da3309189fa49284f335d2c2bcb4cb0b8ad2a59ad92a9bdebeeb8f1ceba511");
  assert.equal(WITHDRAWN_TOPIC, "0xabd2ab552bc04cdbfa4a54107fa44ac8c9cb06f6d21da11933ac05a653be19e9");
});

test("Blockscout pages are followed and only the vault's two events are kept, oldest first", async () => {
  const urls: string[] = [];
  const pages = [
    {
      items: [
        {
          topics: [WITHDRAWN_TOPIC, null],
          data: three(2500n, 1n, 2n),
          block_number: 30,
          block_timestamp: "2026-12-04T03:00:00Z",
        },
        { topics: ["0xc201", null], data: "0x", block_number: 20, block_timestamp: "2026-12-04T02:00:00Z" },
      ],
      next_page_params: { block_number: 20, index: 5 },
    },
    {
      items: [
        { topics: [DEPOSITED_TOPIC], data: two(3n, 4n), block_number: 10, block_timestamp: "2026-12-04T01:00:00Z" },
      ],
      next_page_params: null,
    },
  ];
  const fetcher = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(pages[urls.length - 1]));
  }) as typeof fetch;
  const logs = await readVaultLogs("unichain-sepolia", VAULT, fetcher);
  assert.deepEqual(
    logs.map((l) => [l.topic0, l.block]),
    [
      [DEPOSITED_TOPIC, 10n],
      [WITHDRAWN_TOPIC, 30n],
    ],
  );
  assert.equal(logs[0]?.at, Date.parse("2026-12-04T01:00:00Z"));
  assert.match(urls[1] ?? "", /\?block_number=20&index=5$/);
});

test("the Hedera mirror's next link is followed and its consensus time read", async () => {
  const urls: string[] = [];
  const pages = [
    {
      logs: [{ topics: [DEPOSITED_TOPIC], data: two(1n, 2n), block_number: 5, timestamp: "1796350416.667193104" }],
      links: { next: `/api/v1/contracts/${VAULT}/results/logs?order=asc&limit=100&timestamp=gte:1796350416.6` },
    },
    { logs: [], links: { next: null } },
  ];
  const fetcher = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(pages[urls.length - 1]));
  }) as typeof fetch;
  const logs = await readVaultLogs("hedera-testnet", VAULT, fetcher);
  assert.equal(logs.length, 1);
  assert.equal(Math.round(logs[0]?.at ?? 0), 1796350416667);
  assert.equal(urls.length, 2);
  assert.ok((urls[1] ?? "").startsWith("https://testnet.mirrornode.hedera.com/api/v1/contracts/"));
});

test("a failed explorer answer is an error, not an empty history", async () => {
  const fetcher = (async () => new Response("no", { status: 503 })) as typeof fetch;
  await assert.rejects(readVaultLogs("hedera-testnet", VAULT, fetcher), /503/);
});

test("events turn into [base, quote] on both token orders", () => {
  const dep = { topic0: DEPOSITED_TOPIC, data: two(e18("0.1"), e18("250")), block: 1n, at: 0 };
  const wd = { topic0: WITHDRAWN_TOPIC, data: three(2500n, e18("0.025"), e18("60")), block: 2n, at: 0 };
  assert.deepEqual(
    flowsFrom(eth, [dep, wd]).map((f) => [f.kind, f.amounts]),
    [
      ["deposit", [0.1, 250]],
      ["withdraw", [0.025, 60]],
    ],
  );
  // Hedera: token0 is tUSD, so the second number is the base.
  assert.deepEqual(flowsFrom(hbar, [dep])[0]?.amounts, [250, 0.1]);
});

const pool = { price: 2500, range: { lo: 2000, hi: 3000 } };
const position = (o: Partial<PositionRead> = {}): PositionRead => ({
  holdings: { amounts: [0.1, 250], price: 2500, agent: "0x00000000000000000000000000000000000000cc" },
  pool,
  fees: [0.001, 2.5],
  flows: [],
  ...o,
});
const flow = (kind: Flow["kind"], amounts: [number, number], price: number | null, at: number): Flow => ({
  kind,
  block: 1n,
  at,
  amounts,
  price,
});

test("value, token split and fees at the pool price", () => {
  const s = summarize(position(), 0);
  assert.equal(s.tokens[0].value, 250);
  assert.equal(s.tokens[0].percent, 50);
  assert.equal(s.fees?.value, 5);
  assert.equal(s.value, 505);
  assert.equal(s.sinceDeposit, null);
});

test("since deposit, vs. holding and APR from the deposits and withdrawals", () => {
  const day = 86_400_000;
  // In at 2,000 per base (0.1 + 200 = 400), 0.02 + 40 out at 2,200 (84), now 505 at 2,500.
  const flows = [flow("deposit", [0.1, 200], 2000, 0), flow("withdraw", [0.02, 40], 2200, day)];
  const s = summarize(position({ flows }), 10 * day);
  assert.equal(Math.round((s.sinceDeposit?.value ?? 0) * 1000) / 1000, 189); // 505 + 84 − 400
  assert.equal(Math.round((s.sinceDeposit?.percent ?? 0) * 100) / 100, 47.25);
  // Holding: 0.1 base + 200 at 2,500 = 450 in, 0.02 + 40 = 90 out: 505 + 90 − 450.
  assert.equal(Math.round((s.vsHold ?? 0) * 1000) / 1000, 145);
  assert.equal(Math.round(s.apr ?? 0), Math.round(47.25 * 36.5));
});

test("a flow whose price was not read is valued at today's price, and APR waits an hour", () => {
  const s = summarize(position({ flows: [flow("deposit", [0.1, 200], null, 0)] }), 1000);
  assert.equal(s.sinceDeposit?.value, 505 - 450);
  assert.equal(s.apr, null);
});

test("no explorer history leaves the history lines empty", () => {
  const s = summarize(position({ flows: null }), 0);
  assert.equal(s.vsHold, null);
  assert.equal(s.apr, null);
});

test("the range pill: in range, near an edge, out of range, closed", () => {
  assert.equal(rangeStatus(position()), "in");
  assert.equal(rangeStatus(position({ pool: { ...pool, price: 2950 } })), "edge");
  assert.equal(rangeStatus(position({ pool: { ...pool, price: 3100 } })), "out");
  const closed = position({
    holdings: { amounts: [0, 0], price: null, agent: "0x0000000000000000000000000000000000000000" },
  });
  assert.equal(rangeStatus(closed), "closed");
});
