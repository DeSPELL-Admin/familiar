import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CITATION_JOINED, FactTable, fillStatement, format } from "./facts.ts";

describe("facts", () => {
  const table = new FactTable();
  table.stamp("move_economics", { provider: "coingecko", fetchedAt: "2026-12-08T13:00:00.000Z" });
  table.stamp("outside_signals", { provider: "coingecko", fetchedAt: "2026-12-08T12:59:50.000Z" });
  table.add("Gain", 1.24, "usd", "move_economics", "mainnet-data");
  table.add("OI", 0.24, "ratio", "outside_signals", "mainnet-data");

  it("fills citations with formatted values", () => {
    const r = fillStatement("Open interest rose {F2}; moving gains {F1}. Tier 2 allows it.", table);
    assert.deepEqual(r, { ok: true, text: "Open interest rose 24%; moving gains $1.24. Tier 2 allows it." });
  });
  it("writes a unit once when the statement repeats the one its value carries (DES-1050)", () => {
    const units = new FactTable();
    units.stamp("hedge_paper", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    units.stamp("move_economics", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    units.add("Paper short after re-sizing", 0.0569, "sol", "hedge_paper", "paper");
    units.add("Funding against the short, per day", 0.000129, "ratio", "hedge_paper", "paper");
    units.add("Hold: fees, 24 h", 0.14, "usd", "move_economics", "mainnet-data");
    units.add("Idle days", 0.1, "days", "move_economics", "mainnet-data");
    units.add("Volatility vs the day", 0.91, "multiple", "move_economics", "mainnet-data");
    const cases: [string, string][] = [
      // FJMU council 68 (12-11 08:07 UTC): Nyx wrote "{F29} SOL" and the card read "0.0569 SOL SOL".
      ["the paper short rises to {F1} SOL.", "the paper short rises to 0.0569 SOL."],
      ["funding of {F2}% per day", "funding of 0.0129% per day"],
      ["fees of ${F3} over a day", "fees of $0.14 over a day"],
      ["fees of {F3} USD", "fees of $0.14"],
      ["idle for {F4} days", "idle for 0.1 days"],
      ["at {F5}× the day's pace", "at 0.91× the day's pace"],
      // Without a repeat nothing moves, and a word that only starts like the unit stays.
      ["a short of {F1}, small", "a short of 0.0569 SOL, small"],
      ["{F1} SOLana", "0.0569 SOL SOLana"],
    ];
    for (const [said, shown] of cases) assert.deepEqual(fillStatement(said, units), { ok: true, text: shown }, said);
    const jup = new FactTable("JUP");
    jup.stamp("move_economics", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    jup.add("Idle JUP", 12.5, "sol", "move_economics", "mainnet-data");
    assert.deepEqual(fillStatement("idle {F1} JUP", jup), { ok: true, text: "idle 12.5 JUP" });
    assert.deepEqual(fillStatement("idle {F1} SOL", jup), { ok: true, text: "idle 12.5 JUP SOL" });
  });
  it("gives the size of a cut said in words, not a second minus, and leaves other negatives signed (DES-1050)", () => {
    const signs = new FactTable();
    signs.stamp("hedge_paper", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    signs.stamp("rebalance_economics", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    signs.add("Swing change with the hedge, 24 h", -0.4554154841739093, "ratio", "hedge_paper", "paper");
    signs.add("Rebalance: gain over not swapping", -0.007, "usd", "rebalance_economics", "mainnet-data");
    signs.add("Swing change, up", 0.12, "ratio", "hedge_paper", "paper");
    signs.add("Vault vs. just holding", -0.012, "ratio", "rebalance_economics", "mainnet-data");
    const cases: [string, string][] = [
      // FJMU council 68: Kit's "which lowers the 24 h swing by {F28}" read "by −45.54%".
      ["which lowers the 24 h swing by {F1}.", "which lowers the 24 h swing by 45.54%."],
      ["the swing cut of {F1} may overstate it", "the swing cut of 45.54% may overstate it"],
      ["the hedge reduced it by {F1}", "the hedge reduced it by 45.54%"],
      ["the swing drops by {F1}", "the swing drops by 45.54%"],
      // A gain or a change stays signed: a negative gain is a loss, and "changes by" names no direction.
      ["a rebalance swap would gain {F2}", "a rebalance swap would gain −$0.007"],
      ["the swing changes by {F1}", "the swing changes by −45.54%"],
      ["it lowers the swing. The gain moves by {F2}", "it lowers the swing. The gain moves by −$0.007"],
      // A positive value after a cut word is left as it is.
      ["it lowers the swing by {F3}", "it lowers the swing by 12%"],
      ["it lowers the swing by about {F1}", "it lowers the swing by about 45.54%"],
      // Review of 5e644d3: when another verb, a clause or an adjective/noun "lower"/"cut" stands between, the value
      // measures something else, and unsigning it would show a loss as a gain.
      [
        "The swap lowers risk and beats not swapping by {F2}.",
        "The swap lowers risk and beats not swapping by −$0.007.",
      ],
      ["Swapping cuts idle SOL and raises the gain by {F2}.", "Swapping cuts idle SOL and raises the gain by −$0.007."],
      [
        "After the tier cut, the vault is ahead of holding by {F1}.",
        "After the tier cut, the vault is ahead of holding by −45.54%.",
      ],
      ["Fees dropped, so the swap beats holding by {F2}.", "Fees dropped, so the swap beats holding by −$0.007."],
      ["The lower bound of the range moves by {F1}.", "The lower bound of the range moves by −45.54%."],
      ["At a lower tier the gain changes by {F2}.", "At a lower tier the gain changes by −$0.007."],
      // Review of f03b4e6: only a change amount (a label with "change") loses its minus; a gain or a gap to holding
      // keeps it after any cut word, since no list of verbs ("wins", "exceeds", …) can be complete.
      ["At a lower tier the swap wins by {F2}.", "At a lower tier the swap wins by −$0.007."],
      ["After the drop the vault exceeds holding by {F4}.", "After the drop the vault exceeds holding by −1.2%."],
      ["the swap lowers the gain by {F2}", "the swap lowers the gain by −$0.007"],
      ["a cut of {F4} against holding", "a cut of −1.2% against holding"],
    ];
    for (const [said, shown] of cases) assert.deepEqual(fillStatement(said, signs), { ok: true, text: shown }, said);
  });
  it('drops the "$" in front of a dollar value even when it is too small to start with one (DES-1050)', () => {
    const tiny = new FactTable();
    tiny.stamp("move_economics", { provider: "coingecko", fetchedAt: "2026-12-11T08:07:53.211Z" });
    tiny.add("Tiny loss", -0.0000001, "usd", "move_economics", "mainnet-data");
    assert.deepEqual(fillStatement("a gain of ${F1}", tiny), { ok: true, text: "a gain of a loss under $0.000001" });
  });
  it("rejects digits, unknown ids and empty text", () => {
    assert.equal(fillStatement("Up 5%", table).ok, false);
    assert.equal(fillStatement("Gains {F9}", table).ok, false);
    assert.equal(fillStatement("  ", table).ok, false);
  });
  it("lets a statement name the time window of a fact it cites, and no other digit (DES-991)", () => {
    const windows = new FactTable("JUP");
    windows.stamp("move_economics", { provider: "coingecko", fetchedAt: "2026-12-09T13:46:00.000Z" });
    windows.stamp("outside_signals", { provider: "coingecko", fetchedAt: "2026-12-09T13:46:00.000Z" });
    windows.add("Hold: fees, 24 h", 1.63, "usd", "move_economics", "mainnet-data");
    windows.add("Center on 1h TWAP: cost", 0.2, "usd", "move_economics", "mainnet-data");
    windows.add("Funding vs its 8-hour average", 3.1, "multiple", "outside_signals", "mainnet-data");
    windows.add("Funding vs its 7-day average", 2.2, "multiple", "outside_signals", "mainnet-data");
    windows.add("Vault value", 200, "usd", "move_economics", "mainnet-data");
    windows.add("Funding, 1.5 h", 0.1, "multiple", "outside_signals", "mainnet-data");
    for (const said of [
      "Estimated 24-hour fees of {F1} trail the LVR.",
      "Holding keeps the 24 h fees at {F1}.",
      "Fees over 24 hours come to {F1}; the 1h TWAP move costs {F2}.",
      "Funding runs at {F3} its 8-hour average and {F4} its 7-day average.",
      "Funding is {F4} its 7 days average.",
    ]) {
      assert.equal(fillStatement(said, windows).ok, true, said);
    }
    for (const said of [
      "Fees over 24\u2011hour of {F1}.",
      "The 24\u00a0h fees are {F1}.",
      "The 24\u202fh fees are {F1}.",
    ]) {
      assert.equal(fillStatement(said, windows).ok, true, JSON.stringify(said));
    }
    assert.equal(fillStatement("Fees of {F1}, up \uff15%.", windows).ok, false, "a full-width digit is a digit");
    assert.equal(
      fillStatement("Fees of {F1}, see \uff5bF99\uff5d.", windows).ok,
      false,
      "a full-width brace cites nothing",
    );
    assert.equal(fillStatement("Fees of {F1}, up \u0665%.", windows).ok, false, "an Arabic-Indic digit is a digit");
    for (const said of [
      "The vault holds {F5} and the price may leave the range within 24 hours.",
      "Fees over 48 hours are {F1}.",
      "Fees of {F1} over 24 hours are up 5%.",
      "Funding is {F3} its 8-day average.",
      "Funding is {F6} over 5 hours.",
    ]) {
      assert.deepEqual(fillStatement(said, windows), { ok: false, error: "statement writes a digit itself" }, said);
    }
    // A digit joined to a citation, even an allowed one ("{F1}/24h", "Tier 2({F3})"): refused, saying what to change.
    for (const said of [
      "Fees 2{F1}4 hours.",
      "Tier {F1}2 now.",
      "Fees {F1}24 hours.",
      "Tier 2{F5}.",
      "Fees {F1}.24 hours.",
      "Fees 3,{F1}.",
      "Fees {F1}/24 hours.",
      "Fees {F1}-24 hours.",
      "At {F1}:24.",
      "Fees {F1}/24h.",
      "At Tier 2({F3}).",
    ]) {
      assert.deepEqual(fillStatement(said, windows), { ok: false, error: CITATION_JOINED }, said);
    }
    assert.equal(fillStatement("At Tier 2 ({F3}).", windows).ok, true, "a space between them passes");
  });
  it("tags every fact with who supplied it and when", () => {
    assert.equal(table.get("F2").provider, "coingecko");
    assert.equal(table.get("F2").fetchedAt, "2026-12-08T12:59:50.000Z");
    assert.throws(() => table.add("No stamp", 1, "usd", "lst_economics", "mainnet-data"), /no stamp/);
  });
  it("shows a price under $1 to four places, so a 2% gap on JUP stays visible (DES-991)", () => {
    assert.equal(format(0.2008, "price"), "0.2008");
    assert.equal(format(0.2045, "price"), "0.2045");
    assert.equal(format(142.385, "price"), "142.38");
  });
  it("keeps an amount under a dollar to two significant digits, so a gain and its bar, or fees and LVR, don't read alike (DES-1028, DES-1032)", () => {
    assert.equal(format(0.0044, "usd"), "$0.0044");
    assert.equal(format(-0.001, "usd"), "−$0.001");
    assert.equal(format(0.00999, "usd"), "$0.01");
    assert.equal(format(0.01896, "usd"), "$0.019");
    assert.equal(format(0.02282, "usd"), "$0.023");
    assert.equal(format(-0.0505, "usd"), "−$0.051");
    assert.equal(format(0.1, "usd"), "$0.10");
    assert.equal(format(0.996, "usd"), "$1.00");
    assert.equal(format(1, "usd"), "$1.00");
    assert.equal(format(3.314, "usd"), "$3.31");
    // A value on a half rounds the same way under and over $1.
    assert.equal(format(0.105, "usd"), "$0.11");
    assert.equal(format(1.105, "usd"), "$1.11");
    assert.equal(format(0.995, "usd"), "$1.00");
    assert.equal(format(0.0125, "usd"), "$0.013");
    assert.equal(format(0.0000004, "usd"), "under $0.000001");
    assert.equal(format(-0.0000004, "usd"), "a loss under $0.000001");
    assert.equal(format(0, "usd"), "$0.00");
    assert.equal(format(0.51, "usd"), "$0.51");
    assert.equal(format(-1234.5, "usd"), "−$1,234.50");
  });
  it("writes a negative with a real minus sign, as dollars and the screen do, and no sign on a rounded zero (DES-1035)", () => {
    // 7VF8 on 12-11: Kit's "sits -0.0006% against just holding" came from this text.
    assert.equal(format(-0.000006, "ratio"), "−0.0006%");
    assert.equal(format(-0.0017, "ratio"), "−0.17%");
    assert.equal(format(0.000006, "ratio"), "0.0006%");
    assert.equal(format(-0.00000001, "ratio"), "0%");
    assert.equal(format(-0.25, "sol"), "−0.25 SOL");
    assert.equal(format(-0.00001, "sol"), "0 SOL");
    assert.equal(format(-0.00001, "price"), "0.0000");
    assert.equal(format(-2, "count"), "−2");
    assert.equal(format(-1.5, "minutes"), "−1.5 min");
    assert.equal(format(-3, "days"), "−3 days");
    assert.equal(format(-1.2, "multiple"), "−1.2×");
    assert.equal(format(0.24, "ratio"), "24%");
  });
  it("refuses a non-finite number from a tool", () => {
    assert.throws(() => table.add("Bad", Number.NaN, "usd", "move_economics", "mainnet-data"), /not a finite number/);
  });
});
