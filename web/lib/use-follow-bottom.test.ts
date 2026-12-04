import assert from "node:assert/strict";
import { test } from "node:test";
import { followAtStart, NEAR_BOTTOM, nextFollow } from "./use-follow-bottom.ts";

test("near the bottom the page follows new lines", () => {
  assert.equal(nextFollow(false, { y: 900, lastY: 800, gap: 0 }), true);
  assert.equal(nextFollow(false, { y: 900, lastY: 950, gap: NEAR_BOTTOM }), true);
});

test("scrolling up away from the bottom stops following", () => {
  assert.equal(nextFollow(true, { y: 300, lastY: 900, gap: 700 }), false);
});

test("scrolling down short of the bottom (or the page's own smooth scroll) keeps the current choice", () => {
  assert.equal(nextFollow(true, { y: 500, lastY: 300, gap: 600 }), true);
  assert.equal(nextFollow(false, { y: 500, lastY: 300, gap: 600 }), false);
});

test("the first full read follows only a page that opens at its bottom", () => {
  // An empty thread (or one shorter than the window) starts at the bottom.
  assert.equal(followAtStart(0), true);
  assert.equal(followAtStart(NEAR_BOTTOM), true);
  // A long council log opened at the top is read from the top.
  assert.equal(followAtStart(2766), false);
});
