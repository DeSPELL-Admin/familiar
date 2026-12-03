/**
 * Turns `eth_call` revert data into a plain-English reason for the signature card.
 *
 * Uniswap v4 wraps a reverting hook as `WrappedError(address target, bytes4 selector, bytes reason, bytes details)`
 * (v4-core CustomRevert.sol): `target` is the hook, `selector` the hook function, `reason` our hook's own error and
 * `details` `HookCallFailed()`. Our limit errors come from the FamiliarLimits library (DES-816), used by both the hook
 * and the vault, which checks in this order: SignatureRequired -> CooldownActive -> WidthChanged -> MoveWidthExceeded
 * -> TierShareExceeded.
 */
import type { DecodedRevert, Hex } from "@familiar/shared";
import { type Abi, decodeErrorResult, parseAbi, size, slice, toFunctionSelector } from "viem";

/**
 * Every custom error in the compiled FamiliarVault, FamiliarHook and factory ABIs (DES-816): our own declarations in
 * `contracts/src` plus the ones they inherit (OpenZeppelin, v4-periphery BaseHook).
 */
export const FAMILIAR_ERRORS = parseAbi([
  // FamiliarLimits
  "error SignatureRequired()",
  "error UnknownRange()",
  "error CooldownActive(uint64 readyAt)",
  "error WidthChanged(int24 widthTicks, int24 expectedTicks)",
  "error MoveWidthExceeded(int24 shiftTicks, int24 limitTicks)",
  "error TierShareExceeded(uint256 shareBps, uint256 limitBps)",
  "error InvalidTier(uint8 tier)",
  // FamiliarVault
  "error NotOwner()",
  "error NotAgent()",
  "error NotScorer()",
  "error NotFactory()",
  "error SignatureExpired(uint256 deadline)",
  "error InvalidSignature()",
  "error InvalidShare(uint256 shareBps)",
  "error TierRaiseNotAllowed(uint8 tier, uint8 ceiling)",
  "error TierNotLowered(uint8 newTier, uint8 tier)",
  "error CeilingNotLowered(uint8 newCeiling, uint8 ceiling)",
  "error PriceOutsideWindow(uint160 sqrtPriceX96, uint160 minSqrtPriceX96, uint160 maxSqrtPriceX96)",
  // V4PoolAdapter
  "error NotPoolManager()",
  "error NativeCurrencyNotSupported()",
  "error InvalidRange(int24 tickLower, int24 tickUpper)",
  "error SlippageExceeded(uint256 amountOut, uint256 minAmountOut)",
  "error InsufficientBalance()",
  "error NothingToMove()",
  // FamiliarHook, FamiliarVaultFactory
  "error DynamicFeeNotAllowed()",
  "error UnsupportedHook(address hooks)",
  "error HookAlreadyDeployed(address hook)",
  "error VaultExists(address vault)",
  // Inherited: OpenZeppelin SafeERC20, Address, ReentrancyGuard, ShortStrings; v4-periphery BaseHook
  "error SafeERC20FailedOperation(address token)",
  "error AddressEmptyCode(address target)",
  "error AddressInsufficientBalance(address account)",
  "error FailedInnerCall()",
  "error ReentrancyGuardReentrantCall()",
  "error InvalidShortString()",
  "error StringTooLong(string str)",
  "error HookNotImplemented()",
]);

export const V4_ERRORS = parseAbi([
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error HookCallFailed()",
  "error PriceLimitAlreadyExceeded(uint160 sqrtPriceCurrentX96, uint160 sqrtPriceLimitX96)",
  "error TicksMisordered(int24 tickLower, int24 tickUpper)",
  "error TickMisaligned(int24 tick, int24 tickSpacing)",
  "error TickLowerOutOfBounds(int24 tickLower)",
  "error TickUpperOutOfBounds(int24 tickUpper)",
  "error PoolNotInitialized()",
  "error CurrencyNotSettled()",
  "error ManagerLocked()",
  "error MaximumAmountExceeded(uint128 maximumAmount, uint128 amountRequested)",
  "error MinimumAmountInsufficient(uint128 minimumAmount, uint128 amountReceived)",
]);

const POOL_KEY = "(address,address,uint24,int24,address)";
const MODIFY_PARAMS = "(int24,int24,int256,bytes32)";
const HOOK_FUNCTIONS: Record<string, string> = {
  [toFunctionSelector(`beforeAddLiquidity(address,${POOL_KEY},${MODIFY_PARAMS},bytes)`)]: "beforeAddLiquidity",
  [toFunctionSelector(`beforeRemoveLiquidity(address,${POOL_KEY},${MODIFY_PARAMS},bytes)`)]: "beforeRemoveLiquidity",
};

const DEFAULT_ABI: Abi = [...FAMILIAR_ERRORS, ...V4_ERRORS];

const pct = (bps: bigint) => `${(Number(bps) / 100).toFixed(2)}%`;
/** Latest time a Date can print (year 9999). The vault reports "never" as uint64 max (readyAt at Tier 0). */
const LAST_PRINTABLE = 253_402_300_799n;
const utc = (seconds: bigint) => `${new Date(Number(seconds) * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`;

/**
 * Plain-English sentence for one error. `check_limits` uses it too, so the server's own limit check and the chain's
 * revert read the same.
 */
export function explainError(name: string, args: readonly unknown[]): string {
  const a = args as readonly bigint[];
  switch (name) {
    case "SignatureRequired":
      return "At Tier 0 every move needs the owner's signature";
    case "UnknownRange":
      return "The vault has no range yet (no liquidity was ever added), so the agents cannot move it alone";
    case "CooldownActive":
      return (a[0] as bigint) > LAST_PRINTABLE
        ? "At this tier the agents never move the vault alone"
        : `The cooldown after the last move runs until ${utc(a[0] as bigint)}`;
    case "WidthChanged":
      return `The new range is ${a[0]} ticks wide but must stay ${a[1]}; the agents keep the owner's width`;
    case "PriceOutsideWindow":
      return "The pool price left the move's price window before it was sent";
    case "MoveWidthExceeded":
      return `The range would shift ${a[0]} ticks; this tier allows ${a[1]} ticks per move`;
    case "TierShareExceeded":
      return `The rebalancing swap is ${pct(a[0] as bigint)} of the vault; this tier may move ${pct(a[1] as bigint)} alone`;
    case "SignatureExpired":
      return (a[0] as bigint) > LAST_PRINTABLE
        ? "The owner's signature expired"
        : `The owner's signature expired at ${utc(a[0] as bigint)}`;
    case "NotAgent":
      return "The sender is not the vault's agent wallet";
    case "InvalidSignature":
      return "The owner's signature does not match this move";
    case "InvalidRange":
      return `Invalid range: ticks ${a[0]} to ${a[1]} are not a range this pool accepts`;
    case "SlippageExceeded":
      return `Slippage limit hit: the swap returns ${a[0]} but needs at least ${a[1]}`;
    case "InsufficientBalance":
      return "The vault does not hold enough of the token the swap sells";
    case "NothingToMove":
      return "The vault has no liquidity to move";
    case "NativeCurrencyNotSupported":
      return "The pool uses the chain's native currency, which the vault does not support";
    case "DynamicFeeNotAllowed":
      return "The pool has a dynamic fee, which Familiar does not allow";
    case "SafeERC20FailedOperation":
      return `A token transfer failed (token ${String(args[0])})`;
    case "ReentrancyGuardReentrantCall":
      return "The vault was called again in the middle of a move";
    case "InvalidTier":
      return `Tier ${a[0]} does not exist`;
    case "TierRaiseNotAllowed":
      return `Tier ${a[0]} is above the owner's ceiling, Tier ${a[1]}`;
    case "TierNotLowered":
      return `Tier ${a[0]} is not lower than the current Tier ${a[1]}`;
    case "PriceLimitAlreadyExceeded":
      return "The pool price is already past the swap's price limit";
    case "MaximumAmountExceeded":
      return `Slippage limit hit: the swap needs ${a[1]} but may spend at most ${a[0]}`;
    case "MinimumAmountInsufficient":
      return `Slippage limit hit: the swap returns ${a[1]} but needs at least ${a[0]}`;
    case "TicksMisordered":
      return `Invalid range: lower tick ${a[0]} is not below upper tick ${a[1]}`;
    case "TickMisaligned":
      return `Invalid range: tick ${a[0]} is not on the tick spacing ${a[1]}`;
    case "Error":
      return `contract message "${untrustedText(String(args[0]))}"`;
    case "Panic":
      return `Contract panic (code ${a[0]})`;
    default:
      return `The contract reverted with ${name}`;
  }
}

/**
 * `Error(string)` text is whatever the reverting contract chose to say (a token or another hook can say anything), and
 * it lands on the signature card. Keep it short, one line and free of links, and show it quoted as the contract's words.
 */
export function untrustedText(text: string): string {
  const clean = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link removed]")
    // Bare domains ("claim-refund.xyz/abc") too; this also drops dotted names such as "SafeERC20.safeTransfer".
    .replace(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b(?:\/\S*)?/gi, "[link removed]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

/**
 * An error message fit for the meeting record, which is published to HCS: first line only, no links (RPC URLs can carry
 * API keys), short.
 */
export function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return untrustedText(message.split("\n")[0] ?? "") || "failed";
}

const ORIGIN_PREFIX: Record<DecodedRevert["origin"], string> = {
  hook: "Hook blocked the move",
  vault: "Vault blocked the move",
  "pool-manager": "Pool manager rejected the move",
  unknown: "The move reverted",
};

const FAMILIAR_NAMES = new Set<string>(FAMILIAR_ERRORS.map((e) => e.name));

/**
 * Decode revert data from simulating a move. `abi` defaults to our limit errors plus the v4 errors above; pass the
 * compiled FamiliarVault / FamiliarHook ABIs once deployed to pick up any error added there.
 */
export function decodeRevert(data: Hex, abi: Abi = DEFAULT_ABI): DecodedRevert {
  let current = data;
  let hookFunction: string | null = null;
  let wrapped = false;
  for (let depth = 0; depth < 4; depth++) {
    let decoded: { errorName: string; args: readonly unknown[] | undefined };
    try {
      decoded = decodeErrorResult({ abi, data: current });
    } catch {
      const selector = size(current) >= 4 ? slice(current, 0, 4) : current;
      const origin = wrapped ? "hook" : "unknown";
      return {
        error: "Unknown",
        args: { selector },
        origin,
        reason: `${ORIGIN_PREFIX[origin]}: unknown error ${selector}`,
        data,
      };
    }
    const args = decoded.args ?? [];
    if (decoded.errorName === "WrappedError") {
      wrapped = true;
      hookFunction = HOOK_FUNCTIONS[String(args[1])] ?? hookFunction;
      current = args[2] as Hex;
      continue;
    }
    const origin: DecodedRevert["origin"] = wrapped
      ? "hook"
      : FAMILIAR_NAMES.has(decoded.errorName)
        ? "vault"
        : decoded.errorName === "Error" || decoded.errorName === "Panic"
          ? "unknown"
          : "pool-manager";
    const named: Record<string, string> = {};
    const item = abi.find((x) => x.type === "error" && x.name === decoded.errorName);
    const inputs = item && item.type === "error" ? item.inputs : [];
    args.forEach((value, i) => {
      named[inputs[i]?.name || `arg${i}`] = String(value);
    });
    const where = origin === "hook" && hookFunction ? ` (${hookFunction})` : "";
    return {
      error: decoded.errorName,
      args: named,
      origin,
      reason: `${ORIGIN_PREFIX[origin]}${where}: ${explainError(decoded.errorName, args)}`,
      data,
    };
  }
  return { error: "Unknown", args: {}, origin: "unknown", reason: `${ORIGIN_PREFIX.unknown}: nested too deep`, data };
}

/** Finds revert data inside a viem (or JSON-RPC) error thrown by eth_call. */
export function revertDataFromError(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const data = (current as { data?: unknown }).data;
    if (typeof data === "string" && data.startsWith("0x")) return data as Hex;
    if (data && typeof data === "object") {
      const inner = (data as { data?: unknown }).data;
      if (typeof inner === "string" && inner.startsWith("0x")) return inner as Hex;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
