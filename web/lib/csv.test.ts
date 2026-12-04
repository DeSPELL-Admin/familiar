import assert from "node:assert/strict";
import { test } from "node:test";
import { csvCell, csvText } from "./csv.ts";

test("cells are quoted with quotes doubled", () => {
  assert.equal(csvCell("Moved to 1,890 – 2,090"), '"Moved to 1,890 – 2,090"');
  assert.equal(csvCell('Kit said "hold"'), '"Kit said ""hold"""');
});

test("a cell a spreadsheet would run as a formula is kept as text", () => {
  assert.equal(csvCell("=HYPERLINK(1)"), `"'=HYPERLINK(1)"`);
  assert.equal(csvCell("+1"), `"'+1"`);
  assert.equal(csvCell("@sum"), `"'@sum"`);
  assert.equal(csvCell("-cmd"), `"'-cmd"`);
  assert.equal(csvCell("-1+cmd|' /C calc'!A0"), `"'-1+cmd|' /C calc'!A0"`);
  assert.equal(csvCell(" =1+1"), `"' =1+1"`);
  assert.equal(csvCell("\nline"), `"'\nline"`);
  // A negative result stays a number.
  assert.equal(csvCell("-0.21%"), '"-0.21%"');
});

test("rows join with CRLF", () => {
  assert.equal(
    csvText([
      ["Time", "Type"],
      ["2026-12-05T10:00:00.000Z", "Alone"],
    ]),
    '"Time","Type"\r\n"2026-12-05T10:00:00.000Z","Alone"',
  );
});
