import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, type Hex, parseUnits } from "viem";
import { DEPLOYMENTS } from "./onchain.ts";
import { depositCall, isFlowCall, type ReadCall, revokeAgentCall, withdrawCall } from "./owner-liquidity.ts";
import {
  DEPOSITED_TOPIC,
  type Flow,
  flowsFrom,
  keepChasing,
  MAX_WAIT_MS,
  missingTxs,
  type PositionRead,
  rangeStatus,
  readHistory,
  readNowAfter,
  readVaultLogs,
  shouldWait,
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
          transaction_hash: "0xab",
          block_timestamp: "2026-12-04T03:00:00Z",
        },
        {
          topics: ["0xc201", null],
          data: "0x",
          block_number: 20,
          transaction_hash: "0xab",
          block_timestamp: "2026-12-04T02:00:00Z",
        },
      ],
      next_page_params: { block_number: 20, index: 5 },
    },
    {
      items: [
        {
          topics: [DEPOSITED_TOPIC],
          data: two(3n, 4n),
          block_number: 10,
          transaction_hash: "0xab",
          block_timestamp: "2026-12-04T01:00:00Z",
        },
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
      logs: [
        {
          topics: [DEPOSITED_TOPIC],
          data: two(1n, 2n),
          block_number: 5,
          transaction_hash: "0xab",
          timestamp: "1796350416.667193104",
        },
      ],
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
  const dep = { topic0: DEPOSITED_TOPIC, data: two(e18("0.1"), e18("250")), block: 1n, at: 0, tx: "0x01" as Hex };
  const wd = {
    topic0: WITHDRAWN_TOPIC,
    data: three(2500n, e18("0.025"), e18("60")),
    block: 2n,
    at: 0,
    tx: "0x02" as Hex,
  };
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

test("a flow whose price was not read leaves since deposit and APR out; vs. holding stays", () => {
  const s = summarize(position({ flows: [flow("deposit", [0.1, 200], null, 0)] }), 86_400_000);
  assert.equal(s.sinceDeposit, null);
  assert.equal(s.apr, null);
  assert.equal(s.vsHold, 505 - 450);
});

test("APR waits 7 days after the first deposit, and says so", () => {
  const day = 86_400_000;
  const flows = [flow("deposit", [0.1, 200], 2000, 0)];
  for (const now of [1000, day, 7 * day - 1]) {
    const s = summarize(position({ flows }), now);
    assert.ok(s.sinceDeposit);
    assert.equal(s.apr, null);
    assert.equal(s.aprWaiting, true);
  }
  // From day 7 on, the same yearly rate as before: since deposit stretched to a year.
  const s = summarize(position({ flows }), 7 * day);
  assert.equal(s.aprWaiting, false);
  assert.equal(
    Math.round((s.apr ?? 0) * 100) / 100,
    Math.round((s.sinceDeposit?.percent ?? 0) * (365 / 7) * 100) / 100,
  );
});

test("APR is not waiting when there is no history to wait on", () => {
  assert.equal(summarize(position({ flows: null }), 0).aprWaiting, false);
  assert.equal(summarize(position({ flows: [flow("deposit", [0.1, 200], null, 0)] }), 1000).aprWaiting, false);
});

const noPrice: ReadCall = async () => {
  throw new Error("no archive");
};

const TX_A: Hex = "0x00000000000000000000000000000000000000000000000000000000000000a1";
const TX_B: Hex = "0x00000000000000000000000000000000000000000000000000000000000000b2";
const mirrorWith = (txs: Hex[]) =>
  JSON.stringify({
    logs: txs.map((tx, i) => ({
      topics: [i % 2 ? WITHDRAWN_TOPIC : DEPOSITED_TOPIC],
      data: i % 2 ? three(2500n, 1n, 2n) : two(1n, 2n),
      block_number: i + 1,
      timestamp: `${1796350416 + i}.0`,
      transaction_hash: tx.toUpperCase().replace("0X", "0x"),
    })),
    links: { next: null },
  });

test("right after the owner acts, the history waits until the explorer shows the sent transaction", async () => {
  let calls = 0;
  const fetcher = (async () => new Response(mirrorWith(++calls < 3 ? [TX_A] : [TX_A, TX_B]))) as typeof fetch;
  const h = await readHistory(hbar, VAULT, noPrice, fetcher, { awaitTxs: [TX_B], tries: 5, waitMs: 1 });
  assert.equal(calls, 3);
  assert.equal(h.catchingUp, false);
  assert.equal(h.flows?.length, 2);
});

test("an explorer that never shows it leaves the history out, marked as catching up, and errors do not end the wait", async () => {
  let calls = 0;
  const fetcher = (async () =>
    ++calls === 2 ? new Response("busy", { status: 503 }) : new Response(mirrorWith([TX_A]))) as typeof fetch;
  const h = await readHistory(hbar, VAULT, noPrice, fetcher, { awaitTxs: [TX_B], tries: 3, waitMs: 1 });
  assert.deepEqual(h, { flows: null, catchingUp: true });
  assert.equal(calls, 3);
});

test("a stopped read stops waiting", async () => {
  const ctl = new AbortController();
  let calls = 0;
  const fetcher = (async () => {
    if (++calls === 2) ctl.abort();
    return new Response(mirrorWith([TX_A]));
  }) as typeof fetch;
  await readHistory(hbar, VAULT, noPrice, fetcher, { awaitTxs: [TX_B], tries: 10, waitMs: 1, signal: ctl.signal });
  assert.equal(calls, 2);
});

test("without transactions to wait for, the history is read once", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return new Response(mirrorWith([TX_A]));
  }) as typeof fetch;
  const h = await readHistory(hbar, VAULT, noPrice, fetcher, { awaitTxs: [], tries: 10, waitMs: 1 });
  assert.equal(calls, 1);
  assert.equal(h.flows?.length, 1);
});

test("missing transactions are matched whatever the hex case", () => {
  const logs = [{ topic0: DEPOSITED_TOPIC, data: "0x" as Hex, block: 1n, at: 0, tx: TX_A }];
  assert.deepEqual(missingTxs(logs, [TX_A.toUpperCase().replace("0X", "0x") as Hex, TX_B]), [TX_B]);
});

test("when to wait: a Close that sent no withdrawal waits for nothing; a seen or old action neither", () => {
  const now = 1_000_000;
  // Close after Remove Max: only setAgent(0) went out, so there is no deposit or withdrawal to wait for.
  assert.equal(shouldWait({ txs: [], at: now }, null, now), false);
  // Close of a vault with money: its withdraw is awaited, even if a minute's read ran between its two sends.
  const close = { txs: [TX_A], at: now };
  assert.equal(shouldWait(close, null, now + 1000), true);
  assert.equal(shouldWait(close, close, now + 1000), false);
  assert.equal(shouldWait(close, null, now + MAX_WAIT_MS), false);
});

test("only deposit and withdraw calls are awaited", () => {
  assert.equal(isFlowCall(depositCall(eth, VAULT, [0.01, 20])), true);
  assert.equal(isFlowCall(withdrawCall(VAULT, 2500)), true);
  assert.equal(isFlowCall(revokeAgentCall(VAULT)), false);
  assert.equal(isFlowCall({ data: "0x095ea7b3" }), false); // approve
});

test("after an action the holdings are read only once the RPC's head reaches the action's block", async () => {
  const heads = [99n, 100n, 101n];
  const pinned: (bigint | undefined)[] = [];
  const read: ReadCall = async (call) => {
    pinned.push(call.block);
    throw new Error("block not found");
  };
  await assert.rejects(
    readNowAfter(eth, VAULT, read, 100n, { head: async () => heads.shift() ?? 101n, wait: async () => {} }, 3, 0),
  );
  // Head 99 is behind: nothing read. Head 100 reaches it: read pinned there (and the node failing it is not
  // read unpinned), then 101, then after the tries one unpinned read as the RPC is.
  const blocks = [...new Set(pinned)];
  assert.deepEqual(blocks, [100n, 101n, undefined]);
});

test("a history cut off at the page limit is an error, not a shorter history", async () => {
  const fetcher = (async () =>
    new Response(JSON.stringify({ items: [], next_page_params: { block_number: 1 } }))) as typeof fetch;
  await assert.rejects(readVaultLogs("unichain-sepolia", VAULT, fetcher), /pages of events/);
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

test("after a seen move the card looks again while the chain still shows the old range, and stops once it moves", () => {
  const chase = { range: { lo: 1690, hi: 1726 }, until: 1_000_000 };
  // The RPC still answers the range from before the move: look again.
  assert.equal(keepChasing(chase, { lo: 1690, hi: 1726 }, 10_000), true);
  // The new range is in: stop.
  assert.equal(keepChasing(chase, { lo: 1702, hi: 1738 }, 10_000), false);
  // The move never showed (reverted, or still pending): stop when the look runs out.
  assert.equal(keepChasing(chase, { lo: 1690, hi: 1726 }, 1_000_000), false);
  assert.equal(keepChasing(null, { lo: 1690, hi: 1726 }, 10_000), false);
});
