import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Hex,
  pad,
  parseAbi,
  parseUnits,
  toHex,
  zeroAddress,
} from "viem";
import { DEPLOYMENTS, TOKEN_ABI } from "./onchain.ts";
import {
  depositCall,
  depositSteps,
  isClosed,
  maxDeposit,
  pairedAmounts,
  percentBps,
  previewWithdraw,
  type ReadCall,
  rangeSplit,
  readHoldings,
  readPoolRange,
  revokeAgentCall,
  VAULT_OWNER_ABI,
  withdrawCall,
} from "./owner-liquidity.ts";

const eth = DEPLOYMENTS["eth-usdc"]; // tETH sorts first: base is token0
const hbar = DEPLOYMENTS["hbar-usdc"]; // tUSD sorts first: base is token1
const VAULT: Hex = "0x00000000000000000000000000000000000000aa";
const OWNER: Hex = "0x00000000000000000000000000000000000000bb";
const AGENT: Hex = "0x00000000000000000000000000000000000000cc";
const e18 = (n: string) => parseUnits(n, 18);

/** A vault on a fake RPC: `totalValue`, `agent` and `withdraw` answered from the given pool-order numbers. */
function fakeVault(o: {
  value: [bigint, bigint, bigint];
  agent?: Hex;
  withdraw?: (bps: bigint) => [bigint, bigint];
  allowance?: bigint;
  balance?: bigint;
}): ReadCall & { calls: { to: Hex; data: Hex; from?: Hex }[] } {
  const calls: { to: Hex; data: Hex; from?: Hex }[] = [];
  const read = async (call: { to: Hex; data: Hex; from?: Hex }) => {
    calls.push(call);
    if (call.to !== VAULT) {
      const fn = decodeFunctionData({ abi: TOKEN_ABI, data: call.data }).functionName;
      const result = fn === "allowance" ? (o.allowance ?? 0n) : (o.balance ?? e18("1000000"));
      return encodeFunctionResult({ abi: TOKEN_ABI, functionName: "allowance", result });
    }
    const fn = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: call.data });
    if (fn.functionName === "totalValue")
      return encodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "totalValue", result: o.value });
    if (fn.functionName === "agent")
      return encodeFunctionResult({ abi: VAULT_OWNER_ABI, functionName: "agent", result: o.agent ?? AGENT });
    if (fn.functionName === "withdraw") {
      if (!o.withdraw || call.from !== OWNER) throw new Error("execution reverted: NotOwner()");
      return encodeFunctionResult({
        abi: VAULT_OWNER_ABI,
        functionName: "withdraw",
        result: o.withdraw(fn.args[0]),
      });
    }
    throw new Error(`unexpected ${fn.functionName}`);
  };
  return Object.assign(read, { calls });
}

test("holdings come back in screen order [base, quote] with the pool price, on either token order", async () => {
  // Unichain: 0.2 tETH + 500 tUSD at 2,500 → value 1,000 tUSD.
  const u = await readHoldings(eth, VAULT, fakeVault({ value: [e18("0.2"), e18("500"), e18("1000")] }));
  assert.deepEqual(u.amounts, [0.2, 500]);
  assert.ok(Math.abs((u.price ?? 0) - 2500) < 1e-9);
  assert.equal(u.agent, AGENT);
  // Hedera: token0 is tUSD (50), token1 is tHBAR (200) at 0.25 USD per HBAR → 4 HBAR per tUSD; value in tHBAR 400.
  const h = await readHoldings(hbar, VAULT, fakeVault({ value: [e18("50"), e18("200"), e18("400")] }));
  assert.deepEqual(h.amounts, [200, 50]);
  assert.ok(Math.abs((h.price ?? 0) - 0.25) < 1e-12);
});

test("a vault with nothing in it and no agent is closed; an empty one with its agent is not", async () => {
  const empty = await readHoldings(eth, VAULT, fakeVault({ value: [0n, 0n, 0n], agent: zeroAddress }));
  assert.equal(empty.price, null);
  assert.equal(isClosed(empty), true);
  assert.equal(isClosed(await readHoldings(eth, VAULT, fakeVault({ value: [0n, 0n, 0n] }))), false);
});

test("the remove preview simulates withdraw as the owner and counts what goes beyond the share as fees", async () => {
  const read = fakeVault({
    value: [e18("0.2"), e18("500"), e18("1000")],
    // Half the position plus half of 0.002 tETH and 4 tUSD of fees.
    withdraw: (bps) => [(e18("0.202") * bps) / 10_000n, (e18("504") * bps) / 10_000n],
  });
  const p = await previewWithdraw(eth, VAULT, OWNER, 5000, [0.2, 500], read);
  assert.deepEqual(p.amounts, [0.101, 252]);
  assert.ok(p.fees);
  assert.ok(Math.abs(p.fees[0] - 0.001) < 1e-12 && Math.abs(p.fees[1] - 2) < 1e-9);
  assert.equal(read.calls.at(-1)?.from, OWNER);
});

test("when the RPC can't simulate the withdraw, the preview is the share of the holdings and the fees are unknown", async () => {
  const p = await previewWithdraw(eth, VAULT, OWNER, 2500, [0.2, 500], fakeVault({ value: [0n, 0n, 0n] }));
  assert.deepEqual(p, { amounts: [0.05, 125], fees: null });
});

test("calls: withdraw takes 1–10000 bps, deposit goes in pool order, close revokes the agent with the zero address", () => {
  assert.equal(percentBps(25), 2500);
  assert.equal(percentBps(100), 10_000);
  assert.equal(percentBps(0), 1);
  assert.throws(() => withdrawCall(VAULT, 0));
  assert.throws(() => withdrawCall(VAULT, 10_001));
  const w = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: withdrawCall(VAULT, 10_000).data });
  assert.deepEqual(w.args, [10_000n]);
  // Hedera: base (HBAR) is token1, so [200 HBAR, 50 USD] goes as deposit(50, 200).
  const d = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: depositCall(hbar, VAULT, [200, 50]).data });
  assert.deepEqual(d.args, [e18("50"), e18("200")]);
  const u = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: depositCall(eth, VAULT, [0.2, 500]).data });
  assert.deepEqual(u.args, [e18("0.2"), e18("500")]);
  const r = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: revokeAgentCall(VAULT).data });
  assert.deepEqual([r.functionName, r.args], ["setAgent", [zeroAddress]]);
});

test("adding follows the vault's split; a token it holds none of is not needed", () => {
  assert.deepEqual(pairedAmounts(0, 0.1, [0.2, 500]), [0.1, 250]);
  assert.deepEqual(pairedAmounts(1, 250, [0.2, 500]), [0.1, 250]);
  // Price above the range: the vault is all quote.
  assert.equal(pairedAmounts(0, 1, [0, 500]), null);
  assert.deepEqual(pairedAmounts(1, 100, [0, 500]), [0, 100]);
  assert.deepEqual(maxDeposit([1, 300], [0.2, 500]), [0.12, 300]);
  assert.deepEqual(maxDeposit([1, 300], [0, 500]), [0, 300]);
  assert.deepEqual(maxDeposit([1, 300], [0, 0]), [0, 0]);
});

test("adding approves only the tokens the vault may not pull yet, then deposits", async () => {
  const none = await depositSteps(eth, VAULT, OWNER, [0.1, 250], fakeVault({ value: [0n, 0n, 0n], allowance: 0n }));
  assert.deepEqual(
    none.map((s) => s.label),
    ["Approve tETH", "Approve tUSD", "Add liquidity"],
  );
  const approve = decodeFunctionData({ abi: TOKEN_ABI, data: none[0]?.call.data ?? "0x" });
  assert.deepEqual(approve.args, [getAddress(VAULT), e18("0.1")]);
  assert.equal(none[0]?.call.to, eth.baseToken);
  const enough = await depositSteps(
    eth,
    VAULT,
    OWNER,
    [0.1, 0],
    fakeVault({ value: [0n, 0n, 0n], allowance: e18("1") }),
  );
  assert.deepEqual(
    enough.map((s) => s.label),
    ["Add liquidity"],
  );
});

test("an amount is sent as it prints, and MAX a float's few wei over the balance sends the whole balance", async () => {
  const [base] = (
    await depositSteps(eth, VAULT, OWNER, [0.2, 0], fakeVault({ value: [0n, 0n, 0n], allowance: e18("1") }))
  )
    .map((s) => decodeFunctionData({ abi: VAULT_OWNER_ABI, data: s.call.data }).args)
    .at(-1) as [bigint, bigint];
  assert.equal(base, e18("0.2"));
  // The wallet holds 123.456789012345678901 tUSD; on screen that is the float 123.45678901234568, a little more.
  const balance = 123_456789012345678901n;
  const steps = await depositSteps(
    eth,
    VAULT,
    OWNER,
    [0, Number("123.456789012345678901")],
    fakeVault({ value: [0n, 0n, 0n], allowance: 0n, balance }),
  );
  const approve = decodeFunctionData({ abi: TOKEN_ABI, data: steps[0]?.call.data ?? "0x" });
  assert.equal(approve.args?.[1], balance);
  const deposit = decodeFunctionData({ abi: VAULT_OWNER_ABI, data: steps.at(-1)?.call.data ?? "0x" });
  assert.deepEqual(deposit.args, [0n, balance]);
});

test("an approval is settled once the RPC shows the allowance, so the deposit is not estimated against the old one", async () => {
  let allowance = 0n;
  const read = fakeVault({ value: [0n, 0n, 0n] });
  const lagging: ReadCall = async (call) => {
    if (
      call.to === eth.baseToken &&
      decodeFunctionData({ abi: TOKEN_ABI, data: call.data }).functionName === "allowance"
    )
      return encodeFunctionResult({ abi: TOKEN_ABI, functionName: "allowance", result: allowance });
    return read(call);
  };
  const [approve] = await depositSteps(eth, VAULT, OWNER, [0.1, 0], lagging);
  assert.equal(approve?.label, "Approve tETH");
  assert.equal(await approve?.settled?.(), false);
  allowance = e18("0.1");
  assert.equal(await approve?.settled?.(), true);
});

/** A vault with its ticks, a factory naming the PoolManager, and the PoolManager's Slot0 word for the pool. */
function fakePool(o: { lower: number; upper: number; sqrtPriceX96: bigint }): ReadCall {
  const MANAGER: Hex = "0x00000000000000000000000000000000000000dd";
  const abi = parseAbi([
    "function tickLower() view returns (int24)",
    "function tickUpper() view returns (int24)",
    "function poolManager() view returns (address)",
    "function extsload(bytes32 slot) view returns (bytes32)",
  ]);
  return async ({ to, data }) => {
    const fn = decodeFunctionData({ abi, data }).functionName;
    if (to === VAULT && fn === "tickLower") return encodeFunctionResult({ abi, functionName: fn, result: o.lower });
    if (to === VAULT && fn === "tickUpper") return encodeFunctionResult({ abi, functionName: fn, result: o.upper });
    if (fn === "poolManager") return encodeFunctionResult({ abi, functionName: fn, result: MANAGER });
    // Slot0: sqrtPriceX96 in the low 160 bits, the tick above it (left at 0 here; the price is read from sqrtPrice).
    if (to === MANAGER && fn === "extsload") return pad(toHex(o.sqrtPriceX96), { size: 32 });
    throw new Error(`unexpected ${fn} on ${to}`);
  };
}

test("an empty vault takes the split from its range at the pool price, on either token order", async () => {
  const Q96 = 2n ** 96n;
  // Unichain: tETH is token0; 50² = 2,500 tUSD per tETH; ticks 77000..79000 ≈ 2,208..2,697 (2,500 sits in the upper
  // part, so the range wants more tUSD: 0.1 tETH pairs with about 405 tUSD, worked out by hand from the v4 formulas).
  const u = await readPoolRange(eth, VAULT, fakePool({ lower: 77_000, upper: 79_000, sqrtPriceX96: 50n * Q96 }));
  assert.ok(Math.abs(u.price - 2500) < 1e-6, `price ${u.price}`);
  assert.ok(u.range.lo < 2300 && u.range.lo > 2200 && u.range.hi > 2600 && u.range.hi < 2700, JSON.stringify(u.range));
  const [x, y] = rangeSplit(u);
  assert.ok(x > 0 && y > 0);
  const add = pairedAmounts(0, 0.1, [x, y]);
  assert.ok(add && add[1] > 400 && add[1] < 410, `0.1 tETH pairs with ${add?.[1]} tUSD`);
  // Hedera: tUSD is token0, 2² = 4 tHBAR per tUSD, so 0.25 tUSD per tHBAR; ticks 13000..15000 ≈ 0.223..0.273.
  const h = await readPoolRange(hbar, VAULT, fakePool({ lower: 13_000, upper: 15_000, sqrtPriceX96: 2n * Q96 }));
  assert.ok(Math.abs(h.price - 0.25) < 1e-9, `price ${h.price}`);
  assert.ok(h.range.lo > 0.22 && h.range.lo < 0.23 && h.range.hi > 0.27 && h.range.hi < 0.28, JSON.stringify(h.range));
  assert.ok(rangeSplit(h).every((n) => n > 0));
  // Above the range the deposit is all quote: the base box is not needed.
  const above = rangeSplit({ price: 3000, range: u.range });
  assert.equal(above[0], 0);
  assert.equal(pairedAmounts(0, 1, above), null);
});
