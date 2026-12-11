import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { balanceText, feeAmountsText, fineUsd, gainText, plainUsd, signedUsd, usdTone } from "./format.ts";

describe("fineUsd (DES-1034, the DES-1032 rule on the web)", () => {
  it("keeps two significant digits under $1, so small amounts don't collapse to $0 or $1", () => {
    assert.equal(fineUsd(0.214, 0), "$0.21");
    assert.equal(fineUsd(0.535, 0), "$0.54");
    assert.equal(fineUsd(0.01896), "$0.019");
    assert.equal(fineUsd(0.0036), "$0.0036");
    assert.equal(fineUsd(0.1), "$0.10");
    assert.equal(fineUsd(-0.0505), "−$0.051");
  });

  it("takes cents from $1 up to $10, and `decimals` past that", () => {
    assert.equal(fineUsd(0.996, 0), "$1.00");
    assert.equal(fineUsd(1.07, 0), "$1.07");
    assert.equal(fineUsd(9.994, 0), "$9.99");
    assert.equal(fineUsd(9.996, 0), "$10");
    assert.equal(fineUsd(255.4, 0), "$255");
    assert.equal(fineUsd(1234.5), "$1,234.50");
  });

  it("writes zero plainly and an amount too small to write as under $0.000001", () => {
    assert.equal(fineUsd(0, 0), "$0");
    assert.equal(fineUsd(0), "$0.00");
    assert.equal(fineUsd(0.000_000_4), "under $0.000001");
    assert.equal(fineUsd(-0.000_000_4), "a loss under $0.000001");
  });
});

describe("balanceText (DES-1034)", () => {
  it("shows a USDC balance to the cent, rounded down so the figure shown always fits", () => {
    assert.equal(balanceText(3.9, 2), "3.90");
    assert.equal(balanceText(3.899, 2), "3.89");
    assert.equal(balanceText(0.29, 2), "0.29");
    assert.equal(balanceText(1250, 2), "1,250.00");
    assert.equal(balanceText(0, 2), "0.00");
  });

  it("keeps a non-zero balance under the smallest step visible", () => {
    assert.equal(balanceText(0.004, 2), "0.004");
    assert.equal(balanceText(0.009999, 2), "0.00999");
    assert.equal(balanceText(0.123456789, 4), "0.1234");
  });
});

describe("gainText (DES-1034)", () => {
  it("writes a small vault's sub-cent loss so the amount and the percent agree on the sign", () => {
    assert.deepEqual(gainText(-0.0036, -0.0017), { text: "−$0.0036 (−0.17%)", tone: "neg" });
    assert.deepEqual(gainText(-0.000395, -0.00017), { text: "−$0.0004 (−0.02%)", tone: "neg" });
    assert.deepEqual(gainText(0.0123, 0.0058), { text: "+$0.012 (+0.58%)", tone: "pos" });
  });

  it("keeps dollars as before past $1", () => {
    assert.deepEqual(gainText(12.345, 0.0123), { text: "+$12.35 (+1.23%)", tone: "pos" });
    assert.deepEqual(gainText(-3.5, -0.02), { text: "−$3.50 (−2.00%)", tone: "neg" });
  });

  it("is zero only when both the amount and the percent round to zero", () => {
    assert.deepEqual(gainText(0, 0), { text: "$0.00 (0.00%)", tone: "zero" });
    // A $200 vault's dust: −$0.0036 is −0.0018%, so it reads zero, not "−$0.0036 (0.00%)".
    assert.deepEqual(gainText(-0.0036, -0.000_018), { text: "$0.00 (0.00%)", tone: "zero" });
    // Over half a cent shows even when the percent rounds to 0.00%.
    assert.deepEqual(gainText(-0.006, -0.000_02), { text: "−$0.006 (0.00%)", tone: "neg" });
  });
});

describe("Fees earned on a small vault (DES-1039)", () => {
  it("shows a fee under a cent as an amount, and a real zero as $0.00", () => {
    assert.equal(fineUsd(0.0042), "$0.0042");
    assert.equal(fineUsd(0.000_31), "$0.00031");
    assert.equal(fineUsd(0.16), "$0.16");
    assert.equal(fineUsd(0), "$0.00");
    assert.equal(fineUsd(1234.5), "$1,234.50");
  });

  it("keeps a non-zero token fee visible, and big ones at their usual places", () => {
    assert.equal(feeAmountsText([0.000_012, 0.0031], "SOL", "USDC"), "0.000012 SOL · 0.0031 USDC");
    assert.equal(feeAmountsText([0.0612, 9.7], "SOL", "USDC"), "0.0612 SOL · 9.70 USDC");
    assert.equal(feeAmountsText([5.62, 5.11], "JUP", "USDC"), "5.62 JUP · 5.11 USDC");
    assert.equal(feeAmountsText([0, 0], "SOL", "USDC"), "0.0000 SOL · 0.00 USDC");
  });
});

describe("Track record dollars on a small vault (DES-1041)", () => {
  it("writes a part under a cent with its amount and sign, and keeps dollars as before", () => {
    assert.equal(signedUsd(0.0042), "+$0.0042");
    assert.equal(signedUsd(-0.00072), "−$0.00072");
    assert.equal(signedUsd(-0.18), "−$0.18");
    assert.equal(signedUsd(12.4), "+$12.40");
    assert.equal(signedUsd(-1234.5), "−$1,234.50");
    assert.equal(signedUsd(0), "$0.00");
    assert.equal(signedUsd(0.000_000_4), "$0.00");
  });

  it("colours what it shows: a sub-cent gain is a gain, only a real zero is plain", () => {
    assert.equal(usdTone(0.0042), "pos");
    assert.equal(usdTone(-0.00072), "neg");
    assert.equal(usdTone(0), "zero");
    assert.equal(usdTone(-0.000_000_4), "zero");
    assert.equal(usdTone(null), "zero");
    assert.equal(usdTone(Number.NaN), "zero");
  });

  it("writes a plain figure with a minus only", () => {
    assert.equal(plainUsd(0.0042), "$0.0042");
    assert.equal(plainUsd(-0.18), "−$0.18");
    assert.equal(plainUsd(3.5), "$3.50");
    assert.equal(plainUsd(0), "$0.00");
  });
});

describe("Track record dollars at the edges (DES-1041)", () => {
  it("draws the line at $0.000001: from there it is an amount with a sign, below it a plain zero", () => {
    assert.equal(signedUsd(0.000_001), "+$0.000001");
    assert.equal(usdTone(0.000_001), "pos");
    assert.equal(signedUsd(-0.000_000_999), "$0.00");
    assert.equal(usdTone(-0.000_000_999), "zero");
  });

  it("follows the amount rule under ten cents on any vault, and keeps cents from ten cents up", () => {
    // Under $1 the rule keeps two significant digits, so a large vault's hedge row reads "−$0.054", not "−$0.05".
    assert.equal(signedUsd(-0.054), "−$0.054");
    assert.equal(signedUsd(-0.005), "−$0.005");
    assert.equal(signedUsd(0.0995), "+$0.10");
    assert.equal(signedUsd(0.996), "+$1.00");
    assert.equal(signedUsd(0.1), "+$0.10");
    assert.equal(signedUsd(-0.18), "−$0.18");
    assert.equal(signedUsd(40.126), "+$40.13");
  });
});
