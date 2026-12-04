import assert from "node:assert/strict";
import test from "node:test";
import { REFERENCE_MAX_AGE_SEC, referenceFreshness, referenceMaxAgeSec, referenceValidUntilMs } from "./reference.ts";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

test("Chainlink counts up to the heartbeat plus an hour, then goes stale", () => {
  assert.equal(REFERENCE_MAX_AGE_SEC.chainlink, 90_000);
  const fresh = referenceFreshness({ source: "chainlink", at: ago(86_400) }, NOW);
  assert.deepEqual(fresh, { ok: true, ageSec: 86_400, validUntilMs: NOW + 3_600_000 });
  assert.equal(referenceFreshness({ source: "chainlink", at: ago(90_000) }, NOW).ok, true);

  const stale = referenceFreshness({ source: "chainlink", at: ago(90_001) }, NOW);
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.problem, "stale");
  assert.equal(stale.ageSec, 90_001);
  assert.equal(stale.maxAgeSec, 90_000);
  assert.equal(stale.reason, "The Chainlink price is 90001 s old (limit 90000 s)");
});

test("a Chainlink time a little ahead of our clock is fresh; further ahead or unreadable is not", () => {
  assert.deepEqual(referenceFreshness({ source: "chainlink", at: ago(-5) }, NOW), {
    ok: true,
    ageSec: 0,
    validUntilMs: NOW + 5_000 + 90_000_000,
  });
  const future = referenceFreshness({ source: "chainlink", at: ago(-6) }, NOW);
  assert.equal(future.ok, false);
  if (!future.ok) assert.equal(future.problem, "future");
  const garbled = referenceFreshness({ source: "chainlink", at: "not a time" }, NOW);
  assert.equal(garbled.ok, false);
  if (!garbled.ok) {
    assert.equal(garbled.problem, "no-time");
    assert.equal(garbled.reason, "The Chainlink price has no usable time");
  }
});

test("the mainnet replay price never goes stale, whatever its time says", () => {
  assert.equal(referenceMaxAgeSec("mainnet-replay"), null);
  const old = { source: "mainnet-replay" as const, at: "2026-11-19T17:22:00.000Z" };
  assert.deepEqual(referenceFreshness(old, NOW), { ok: true, ageSec: null, validUntilMs: null });
  assert.deepEqual(referenceFreshness({ ...old, at: "garbled" }, NOW), { ok: true, ageSec: null, validUntilMs: null });
  assert.equal(referenceValidUntilMs(old), null);
  // A tighter limit for the expiring sources never makes the replay expire.
  assert.deepEqual(referenceFreshness(old, NOW, 60), { ok: true, ageSec: null, validUntilMs: null });
  assert.equal(referenceValidUntilMs(old, 60), null);
});

test("a caller can tighten the limit, and validUntil follows it", () => {
  const quote = { source: "chainlink" as const, at: ago(30) };
  const tight = referenceFreshness(quote, NOW, 20);
  assert.equal(tight.ok, false);
  if (!tight.ok) assert.equal(tight.reason, "The Chainlink price is 30 s old (limit 20 s)");
  assert.equal(referenceValidUntilMs(quote, 60), NOW + 30_000);
  assert.equal(referenceValidUntilMs(quote), NOW - 30_000 + 90_000_000);
  assert.equal(referenceValidUntilMs({ source: "chainlink", at: "garbled" }), null);
});
