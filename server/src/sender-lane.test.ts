import assert from "node:assert/strict";
import { test } from "node:test";
import { inSenderLane } from "./sender-lane.ts";

const A = "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee";
const B = "0x0000000000000000000000000000000000000b0b";

/** A run that marks when it starts and ends, and finishes when the test says so. */
function gate(name: string, log: string[]) {
  let open = () => {};
  let fail = (_: Error) => {};
  const run = () =>
    new Promise<string>((resolve, reject) => {
      log.push(`start ${name}`);
      open = () => {
        log.push(`end ${name}`);
        resolve(name);
      };
      fail = (error) => {
        log.push(`fail ${name}`);
        reject(error);
      };
    });
  return { run, open: () => open(), fail: (error: Error) => fail(error) };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

test("one send at a time per address and chain, in the order asked, whatever the address's letter case", async () => {
  const log: string[] = [];
  const first = gate("first", log);
  const second = gate("second", log);
  const third = gate("third", log);
  const results = [
    inSenderLane(1301, A, first.run),
    inSenderLane(1301, A.toLowerCase(), second.run),
    inSenderLane(1301, A, third.run),
  ];
  await turn();
  assert.deepEqual(log, ["start first"]);
  first.open();
  await turn();
  assert.deepEqual(log, ["start first", "end first", "start second"]);
  second.open();
  await turn();
  third.open();
  assert.deepEqual(await Promise.all(results), ["first", "second", "third"]);
  assert.deepEqual(log, ["start first", "end first", "start second", "end second", "start third", "end third"]);
});

test("a send that fails rejects its own caller only; the next one in the lane still goes", async () => {
  const log: string[] = [];
  const failing = gate("failing", log);
  const next = gate("next", log);
  const failed = inSenderLane(296, A, failing.run);
  const after = inSenderLane(296, A, next.run);
  await turn();
  failing.fail(new Error("nonce too low"));
  await assert.rejects(failed, /nonce too low/);
  await turn();
  next.open();
  assert.equal(await after, "next");
  assert.deepEqual(log, ["start failing", "fail failing", "start next", "end next"]);

  // A run that throws before returning a promise counts as a failure too.
  await assert.rejects(
    inSenderLane(296, A, () => {
      throw new Error("could not sign");
    }),
    /could not sign/,
  );
  assert.equal(await inSenderLane(296, A, async () => "still open"), "still open");
});

test("another chain or another address does not wait", async () => {
  const log: string[] = [];
  const unichain = gate("unichain", log);
  const hedera = gate("hedera", log);
  const other = gate("other address", log);
  const results = [
    inSenderLane(1301, A, unichain.run),
    inSenderLane(296, A, hedera.run),
    inSenderLane(1301, B, other.run),
  ];
  await turn();
  assert.deepEqual(log, ["start unichain", "start hedera", "start other address"]);
  other.open();
  hedera.open();
  unichain.open();
  assert.deepEqual(await Promise.all(results), ["unichain", "hedera", "other address"]);
});
