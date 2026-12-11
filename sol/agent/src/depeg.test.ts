import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEPEG_LOOKBACK_HOURS, depegReading, type RatioPoint, recentRatios } from "./depeg.ts";

const POOL = 1.315573;
const END = 1_796_000_000;

/** Hourly points, the last at END, each `gaps[i]` under the pool ratio (oldest first). */
function hours(gaps: number[]): RatioPoint[] {
  return gaps.map((g, i) => ({ t: END - (gaps.length - 1 - i) * 3600, ratio: POOL * (1 - g) }));
}

describe("depegReading (DES-1068)", () => {
  it("reads nothing without a pool ratio or market points", () => {
    assert.equal(depegReading(hours([0.01]), null), null);
    assert.equal(depegReading(hours([0.01]), 0), null);
    assert.equal(depegReading([], POOL), null);
  });

  it("does not turn on for one hour's dip: 7VF8's 12-11 meetings 15 to 21", () => {
    // The hourly readings of meetings 15 to 21, one an hour, after a quiet morning.
    const r = depegReading(hours([0, 0, 0, 0, 0, -0.0028, -0.0016, 0.002, 0.0041, 0.0139, -0.0131, 0.0007]), POOL);
    assert.ok(r);
    assert.equal(r.on, false);
    // At meeting 19 alone (0.0139 last) the median of the last six hours is still under 0.5%.
    const at19 = depegReading(hours([0, 0, 0, 0, 0, -0.0028, -0.0016, 0.002, 0.0041, 0.0139]), POOL);
    assert.equal(at19?.on, false);
    assert.ok((at19?.gap ?? 1) < 0.005);
  });

  it("turns on when six hours sit under the pool ratio", () => {
    const r = depegReading(hours([0, 0, 0, 0.008, 0.008, 0.008, 0.008, 0.008, 0.008]), POOL);
    assert.ok(r);
    assert.equal(r.on, true);
    assert.ok(Math.abs(r.gap - 0.008) < 1e-12);
    assert.equal(r.points, 6);
  });

  it("stays on between the two gaps and turns off under 0.25%", () => {
    const on = [0.008, 0.008, 0.008, 0.008, 0.008, 0.008];
    assert.equal(depegReading(hours([...on, 0.004, 0.004, 0.004, 0.004, 0.004, 0.004]), POOL)?.on, true);
    assert.equal(depegReading(hours([...on, 0.002, 0.002, 0.002, 0.002, 0.002, 0.002]), POOL)?.on, false);
    // Without the day before, 0.4% under does not turn it on.
    assert.equal(depegReading(hours([0.004, 0.004, 0.004, 0.004, 0.004, 0.004]), POOL)?.on, false);
  });

  it("the day's first short windows do not turn it on", () => {
    // One point 2% under at the start of the day, then the pool ratio.
    const r = depegReading(hours([0.02, ...Array(12).fill(0)]), POOL);
    assert.equal(r?.on, false);
  });

  it("a short history still reads its last point", () => {
    assert.equal(depegReading(hours([0.008, 0.008]), POOL)?.on, true);
  });

  it("keeps the last day of points, oldest first", () => {
    const points = hours(Array(48).fill(0)).reverse();
    const recent = recentRatios(points);
    assert.equal(recent.length, DEPEG_LOOKBACK_HOURS);
    assert.equal(recent.at(-1)?.t, END);
    assert.ok(recent.every((p, i) => i === 0 || p.t > (recent[i - 1] as RatioPoint).t));
  });
});
