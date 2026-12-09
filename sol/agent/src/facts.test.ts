import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FactTable, fillStatement, format } from "./facts.ts";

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
  it("rejects digits, unknown ids and empty text", () => {
    assert.equal(fillStatement("Up 5%", table).ok, false);
    assert.equal(fillStatement("Gains {F9}", table).ok, false);
    assert.equal(fillStatement("  ", table).ok, false);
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
  it("refuses a non-finite number from a tool", () => {
    assert.throws(() => table.add("Bad", Number.NaN, "usd", "move_economics", "mainnet-data"), /not a finite number/);
  });
});
