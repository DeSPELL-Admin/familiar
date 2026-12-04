# Uniswap feedback

From the Familiar team, ETHGlobal Agentic Markets (Building from Scratch). We built a vault whose AI agents move a
Uniswap v4 concentrated-liquidity range, with a v4 hook that enforces per-Tier limits on-chain, on Unichain Sepolia
and on Hedera Testnet (where we deployed v4 ourselves). Everything below happened while building it; issue ids
(`DES-8xx`) are our tracker's.

**Stack:** `@uniswap/v4-core` 1.0.2, `@uniswap/v4-periphery` 1.0.3 (BaseHook, HookMiner), Foundry, viem 2 on the
server. We did not use the v4 SDK: the server reads pools through `extsload` and decodes `Swap` events with viem.

**Where the v4 code is:** [README → Where Uniswap v4 is used](README.md#where-uniswap-v4-is-used).

## What worked well

- **`unlock` + flash accounting made a whole range move one atomic step.** Remove liquidity, rebalancing swap, add
  liquidity and settle all happen inside one `unlockCallback`
  ([`V4PoolAdapter.sol`](contracts/src/adapters/V4PoolAdapter.sol#L140-L198)). If the hook rejects the add, the whole
  move reverts and nothing is left half-done. This is exactly what a risk-limited agent needs.
- **`beforeAddLiquidity` / `beforeRemoveLiquidity` with `hookData` was enough to enforce our policy.** The hook checks
  timing (Tier 0, cooldown) on the remove leg and the full limit on the add leg against its own record of each vault's
  range ([`FamiliarHook.sol`](contracts/src/FamiliarHook.sol#L91-L145)). Three permission bits, no admin functions.
- **The same limit library in the hook and in the vault.** Because hooks are pool-level, we put the check in one
  library (`FamiliarLimits`) the vault also runs, so hookless pools get the same rule. v4's design made this split
  natural.
- **`HookMiner` and CREATE2 worked first time** with deployer = our factory, and `BaseHook`'s constructor check caught
  wrong permission bits early in tests.
- **Testing against a real PoolManager** in Foundry (hook pool and hookless pool, plus fuzz tests) was easy; about
  100 contract tests run in CI on every pull request. A full Unichain Sepolia fork rehearsal of our four deploy scripts
  (19 transactions) passed with no contract or script changes.
- **Reading state without StateView.** `extsload` on PoolManager plus the StateLibrary slot layout let the server read
  slot0, liquidity, fee growth and position info on any chain, including one with no StateView deployed.
- **The v4 deployments page** gave us every Unichain Sepolia address we needed (PoolManager, StateView, V4Quoter,
  PositionManager, Universal Router, Permit2) in one place.

## What was hard

1. **A hook cannot be attached to an existing pool.** On-chain enforcement means creating our own hooked pool, which
   in a real market would compete with the deep existing pool for the same pair and get almost no flow. Every LP
   manager we looked at (Arrakis, Gamma, Steer, Charm) keeps rules in the vault for this reason. We ended up enforcing
   twice (hook + vault) and treating the hook as defense in depth. A way to attach *position-level* policy to a
   position in an existing pool would make hooks much more useful for LP managers.
2. **The hook sees the router, not the user.** `sender` in `beforeAddLiquidity` is whoever called `modifyLiquidity`.
   To know "this is one of our vaults" we had the factory deploy the hook itself (CREATE2 from the factory) and the hook
   trust exactly `factory.isVault(sender)`. It works, but there is no documented pattern for "hook that only governs
   positions of contracts it trusts", and we had to reason it out.
3. **The hook cannot see the rebalancing swap's value on its own.** Our limit is "swap value ÷ vault value". The swap
   happens between the remove and add legs in the same unlock; the hook only gets what the vault puts in `hookData`.
   We pass both values from the vault, rounded against the swap, and accept that the hook trusts the vault's numbers.
4. **Dynamic-fee keys and a hook that refuses them.** A pool key with the dynamic-fee flag and our hook can never be
   initialized, but nothing stopped our factory from registering a vault on that key. A reviewer caught it; we now
   refuse dynamic fees in both the factory and `beforeInitialize`.
5. **Decoding hook reverts.** A hook revert arrives as
   `WrappedError(address target, bytes4 selector, bytes reason, bytes details)` with `details` = `HookCallFailed()`.
   Our signature card has to show the owner *why* a move was blocked (for example, the Tier share over its limit), so we wrote our
   own decoder that unwraps it ([`server/src/agents/revert.ts`](server/src/agents/revert.ts)). A small official decoder
   (or a docs page with an example) would help every hook author.
6. **No official v4 on Hedera.** Uniswap's deployment list does not include Hedera, so we deploy the unmodified
   v4-core 1.0.2 `PoolManager` build artifact ourselves ([`DeployV4.s.sol`](contracts/script/DeployV4.s.sol)).
   Questions we had to answer alone: transient storage (`evm_version = cancun`) on Hedera's EVM, the CREATE2 deployer,
   the 24 KB limit, and gas (about 5.8M gas for PoolManager, roughly 10 HBAR at testnet gas prices). Result on Hedera
   Testnet: it works as is. Transient storage works, also across a hook's `beforeSwap` → `afterSwap`; the official
   `PoolManager` (24,009 runtime bytes) fits under the 24 KB limit; the factory deploys our hook at a CREATE2-mined
   address. One surprise: sending HBAR to a fresh EVM address creates a hollow account and charges the creation fee as
   gas (about 610k), so the gas limit has to come from the relay's estimate.
7. **License check for a testnet deploy.** `PoolManager.sol` is BUSL-1.1. Deploying it ourselves on a testnet for a
   hackathon is non-production use, but we spent time confirming that. A sentence in the README of v4-core on
   "deploying v4 on a chain Uniswap does not support (testnets, hackathons)" would save that.
8. **Contract size.** A vault that holds a v4 position, does the swap and checks limits is about 19 KB of runtime code
   (21.6 KB of creation code), so a factory embedding that creation code next to its own logic would pass the 24 KB
   limit. We moved vault creation into a linked external library (22.5 KB on its own). (That then tripped a Foundry
   behavior: `forge script` deploys linked libraries before `run()` from its default sender, so first broadcasts on a
   fresh chain failed until we required `--sender`.)
9. **Uncollected fees are invisible to a simple value read.** To compare a move with "had we held", the held side
   needs the fees it had earned but not collected. We read `feeGrowthInside` and the position's last fee growth from
   PoolManager storage, as StateLibrary does, in TypeScript ([`server/src/scorer/fees.ts`](server/src/scorer/fees.ts)).
   We re-implemented StateLibrary's slot math in TypeScript for this and for pool reads; a TS helper in the v4 SDK
   for "read X from PoolManager via `extsload`" would have saved that work.
10. **Price history on a testnet.** There is no official v4 subgraph for Unichain Sepolia, and our agents need a week
    of prices. We recorded the Unichain mainnet ETH/USDC v4 pool from its `Swap` events and replay it into our testnet
    pool with `PoolSwapTest`.
11. **Test routers in scripts.** `PoolSwapTest` / `PoolModifyLiquidityTest` are the easiest way to swap and seed
    liquidity from scripts, but a position added through the test router is owned by the router (keyed by salt), so
    anyone can remove it. Fine for test tokens; we had to document it and make the replayer refill it with limits.
12. **OpenZeppelin remappings.** v4-core ships a partial OpenZeppelin copy under `lib/`. When we also needed the full
    OpenZeppelin (and its upgradeable twin) for ERC-8004 registries, remapping order ("first match wins") decided which
    copy each file got.

## Suggestions

- **Position-level hooks or policy for existing pools** (point 1). This is the single thing that would let an LP
  manager enforce agent limits on-chain where the liquidity actually is.
- **A "trusted callers" hook pattern** in the docs or v4-periphery: a hook that governs only positions of contracts
  deployed by a given factory (point 2).
- **An official revert decoder** for `WrappedError` in the SDK, and an example in the hooks docs (point 5).
- **A TypeScript `StateLibrary`** in the v4 SDK: slot helpers for slot0, liquidity, fee growth inside, position info
  over `extsload` (point 9).
- **Guidance for deploying v4 where Uniswap has not**: license note, `evm_version`, CREATE2 deployer, expected gas
  (points 6 and 7).
- **A minimal "owned position" test router**, or a note in the v4-core test routers about who owns positions they add
  (point 11).

## Docs we used

- [v4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments) (Unichain Sepolia addresses)
- v4-core sources: `Hooks.sol`, `CustomRevert.sol`, `StateLibrary.sol`, `TransientStateLibrary.sol`
- v4-periphery `BaseHook.sol`, `HookMiner.sol`
- [v4-subgraph](https://github.com/Uniswap/v4-subgraph) (to confirm there is no Unichain Sepolia deployment)
