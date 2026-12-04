import assert from "node:assert/strict";
import { test } from "node:test";
import { createPoller } from "./poller.ts";

/** A read the test answers by hand, and timers the test fires by hand. */
function harness() {
  const answers: ((v: number) => void)[] = [];
  const applied: number[] = [];
  const timers = new Map<number, () => void>();
  let next = 0;
  let reads = 0;
  const poller = createPoller<number>({
    read: () => {
      reads++;
      return new Promise((resolve) => answers.push(resolve));
    },
    apply: (v) => {
      applied.push(v);
      return 1000;
    },
    setTimer: (run) => {
      timers.set(++next, run);
      return next;
    },
    clearTimer: (t) => timers.delete(t as number),
  });
  const settle = () => new Promise((r) => setImmediate(r));
  return { poller, answers, applied, timers, settle, reads: () => reads };
}

test("one read at a time and one timer: a poke while a read is out drops that answer and reads again", async () => {
  const h = harness();
  h.poller.poke();
  h.poller.poke(); // a record came back from an answer while the first read was out
  assert.equal(h.reads(), 1, "no second read at once");
  h.answers.shift()?.(1); // the older answer
  await h.settle();
  assert.deepEqual(h.applied, [], "the older answer is dropped");
  assert.equal(h.reads(), 2, "read again");
  h.answers.shift()?.(2);
  await h.settle();
  assert.deepEqual(h.applied, [2]);
  assert.equal(h.timers.size, 1, "one timer");
});

test("a timer and a poke make one loop, and stop ends it", async () => {
  const h = harness();
  h.poller.poke();
  h.answers.shift()?.(1);
  await h.settle();
  assert.equal(h.timers.size, 1);
  h.poller.poke(); // clears the timer and reads now
  assert.equal(h.timers.size, 0);
  h.answers.shift()?.(2);
  await h.settle();
  assert.equal(h.timers.size, 1);
  const [fire] = h.timers.values();
  fire?.();
  assert.equal(h.reads(), 3);
  h.poller.stop();
  h.answers.shift()?.(3);
  await h.settle();
  assert.deepEqual(h.applied, [1, 2], "nothing applied after stop");
  assert.equal(h.timers.size, 0);
});
