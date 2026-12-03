import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Abi, createPublicClient, custom, encodeErrorResult, parseAbi, toFunctionSelector } from "viem";
import { decodeRevert, explainError, FAMILIAR_ERRORS, revertDataFromError, V4_ERRORS } from "./revert.ts";

const HOOK = "0x00000000000000000000000000000000000a0a00";
const beforeAdd = toFunctionSelector(
  "beforeAddLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)",
);

function wrapped(inner: `0x${string}`) {
  return encodeErrorResult({
    abi: V4_ERRORS,
    errorName: "WrappedError",
    args: [HOOK, beforeAdd, inner, encodeErrorResult({ abi: V4_ERRORS, errorName: "HookCallFailed" })],
  });
}

test("a hook's tier-share error inside v4 WrappedError becomes a plain reason", () => {
  const inner = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "TierShareExceeded", args: [3120n, 1000n] });
  const decoded = decodeRevert(wrapped(inner));
  assert.equal(decoded.error, "TierShareExceeded");
  assert.equal(decoded.origin, "hook");
  assert.deepEqual(decoded.args, { shareBps: "3120", limitBps: "1000" });
  assert.equal(
    decoded.reason,
    "Hook blocked the move (beforeAddLiquidity): The rebalancing swap is 31.20% of the vault; this tier may move 10.00% alone",
  );
});

test("vault errors decode without the wrapper", () => {
  const cooldown = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "CooldownActive", args: [1796000000n] });
  const decoded = decodeRevert(cooldown);
  assert.equal(decoded.origin, "vault");
  assert.match(decoded.reason, /^Vault blocked the move: The cooldown after the last move runs until \d{4}-/);
  const width = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "MoveWidthExceeded", args: [1200, 960] });
  assert.equal(
    decodeRevert(width).reason,
    "Vault blocked the move: The range would shift 1200 ticks; this tier allows 960 ticks per move",
  );
  assert.equal(
    decodeRevert(encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "SignatureRequired" })).reason,
    "Vault blocked the move: At Tier 0 every move needs the owner's signature",
  );
});

test("the vault's width, price-window and never-ready errors read plainly", () => {
  const reason = (errorName: string, args: readonly unknown[]) =>
    decodeRevert(encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName, args } as never)).reason;
  assert.equal(
    reason("WidthChanged", [900, 960]),
    "Vault blocked the move: The new range is 900 ticks wide but must stay 960; the agents keep the owner's width",
  );
  assert.equal(
    reason("PriceOutsideWindow", [2n ** 96n, 2n ** 95n, 2n ** 97n]),
    "Vault blocked the move: The pool price left the move's price window before it was sent",
  );
  assert.equal(
    reason("UnknownRange", []),
    "Vault blocked the move: The vault has no range yet (no liquidity was ever added), so the agents cannot move it alone",
  );
  // readyAt() is uint64 max at Tier 0: no date to print.
  assert.equal(
    reason("CooldownActive", [2n ** 64n - 1n]),
    "Vault blocked the move: At this tier the agents never move the vault alone",
  );
});

test("Error(string) and unknown selectors still give a reason", () => {
  const revert = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["paused"] });
  assert.equal(decodeRevert(revert).reason, 'The move reverted: contract message "paused"');
  const phishing = encodeErrorResult({
    abi: parseAbi(["error Error(string)"]),
    errorName: "Error",
    args: [`Sign again at https://evil.example/claim\u202e now${" pad".repeat(60)}`],
  });
  const shown = decodeRevert(phishing).reason;
  assert.match(shown, /^The move reverted: contract message "Sign again at \[link removed\] now pad/);
  assert.doesNotMatch(shown, /evil|\u202e/);
  assert.ok(shown.length < 180);
  const bare = encodeErrorResult({
    abi: parseAbi(["error Error(string)"]),
    errorName: "Error",
    args: ["Funds stuck, visit claim-refund.xyz/abc or Sub.Domain.io to recover"],
  });
  assert.equal(
    decodeRevert(bare).reason,
    'The move reverted: contract message "Funds stuck, visit [link removed] or [link removed] to recover"',
  );
  const unknown = decodeRevert(wrapped("0xdeadbeef"));
  assert.equal(unknown.origin, "hook");
  assert.equal(unknown.reason, "Hook blocked the move: unknown error 0xdeadbeef");
});

test("revert data is found inside a viem eth_call error", async () => {
  const inner = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "TierShareExceeded", args: [3120n, 1000n] });
  const data = wrapped(inner);
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method }) {
          if (method === "eth_call") {
            throw Object.assign(new Error("execution reverted"), { code: 3, data });
          }
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
  const error = await client.call({ to: "0x0000000000000000000000000000000000000001", data: "0x" }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(error, "eth_call should throw");
  assert.equal(revertDataFromError(error), data);
});

test("every custom error declared in the contracts decodes by name, with the same signature", () => {
  const root = fileURLToPath(new URL("../../../contracts/src", import.meta.url));
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".sol"));
  const declared = new Set<string>();
  for (const file of sources) {
    for (const m of readFileSync(join(root, file), "utf8").matchAll(/^\s*(error\s+\w+\([^)]*\));/gm)) {
      if (m[1]) declared.add(m[1].replace(/\s+/g, " "));
    }
  }
  assert.ok(declared.size >= 28, `found ${declared.size} errors`);
  const ours = new Map<string, string>(FAMILIAR_ERRORS.map((e) => [e.name, toFunctionSelector(e as never)]));
  for (const line of declared) {
    const [item] = parseAbi([line] as string[]) as unknown as Abi;
    assert.ok(item?.type === "error", line);
    assert.equal(ours.get(item.name), toFunctionSelector(item as never), `${line} is missing or differs`);
  }
  // The errors a move can run into read as sentences, not "reverted with <name>".
  const movePath = ["NotAgent", "InvalidRange", "SlippageExceeded", "InsufficientBalance", "NothingToMove"];
  for (const name of [...movePath, "DynamicFeeNotAllowed", "UnknownRange", "PriceOutsideWindow"]) {
    assert.doesNotMatch(explainError(name, [1n, 2n, 3n]), /reverted with/, name);
  }
});
