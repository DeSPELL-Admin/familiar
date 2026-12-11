import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { balanceText, fineUsd } from "./format.ts";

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
    assert.equal(balanceText(0.123456789, 4), "0.1234");
  });
});
