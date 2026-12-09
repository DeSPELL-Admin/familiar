# @familiar/sol-program

The `familiar_vault` Anchor program and its TypeScript client. An AI agent manages one Orca Whirlpool position and the
vault's idle SOL within limits the owner sets per job; funds only ever leave to the owner.

| Path | What it is |
|---|---|
| `programs/familiar_vault/` | The program (Anchor 1.2.2) |
| `client/` | `@familiar/sol-program`: IDL, TS types, addresses, PDAs, `decodeVault`, reference price, error names |
| `client/vault-program.ts` | `@familiar/sol-program/vault-program`: `SolanaVaultProgram`, the agent's `VaultProgram` port over RPC |
| `tests/vault.test.ts` | Integration tests on a local validator with Orca Whirlpool and SPL Stake Pool cloned from devnet |
| `tests/adapter.test.ts` | The adapter on the same validator, as the executor uses it |
| `scripts/` | `anchor-test.mjs` (the `test` script), `idl.mjs` (rebuild and copy the IDL into `client/idl`) |

## Accounts

| Account | Address |
|---|---|
| Vault | PDA `["vault", owner, whirlpool]` |
| SOL account (holds SOL only inside `stake`/`unstake`) | PDA `["sol", vault]` |
| Staging wSOL account (created and closed inside `stake`) | PDA `["stage", vault]` |
| Token A, token B, LST | the vault's associated token accounts |
| Position NFT | the vault's associated token account for the position mint (the vault owns the position) |

## Who does what

| Instruction | Owner | Agent |
|---|---|---|
| `create_vault`, `set_stake_pool`, `deposit`, `withdraw`, `set_agent`, `update_limits` | yes | no (`OwnerOnly`) |
| `set_paused` | pause and resume | pause only |
| `set_tier` | any tier, above the cap too | up one step at a time up to the cap (`TierRaiseNotAllowed`) once the job's cooldown has passed (`CooldownActive`); the raise starts the new tier's cooldown. Down freely |
| `set_cap` | any | lower only (`CapRaiseNeedsOwner`); lowering pulls the tier down with it |
| `open_position`, `close_position` | no limits | LP tier, cooldown, same width and shift limit, deposit limit, reference price |
| `increase_liquidity` | no limits | LP tier, cooldown, deposit limit, reference price |
| `swap` (job `lp` or `rebalance`) | no limits | job's tier share of the vault's value, cooldown, reference price |
| `stake`, `unstake` (SPL Stake Pool, SOL side) | no limits | LST tier share, cooldown, reference price |

`set_stake_pool` refuses a stake pool whose token is one of the whirlpool's own tokens (`WrongPool`): the vault would
count it twice.

`withdraw` sends any of the vault's token accounts only to a token account the owner owns, and sweeps stray lamports
from the SOL account to the owner. Withdrawing the position NFT hands the position to the owner.

## Limits per job

Share of the vault's value per action, by tier 0/1/2/3 (tier 0 is off). Cooldowns are per job and tier, set by the
owner (the client's defaults: 30/15/5 min for tiers 1/2/3).

| Job | Tier 1 | Tier 2 | Tier 3 |
|---|---|---|---|
| LP (range move shift, in range widths) | 1 width | 2 widths | 4 widths |
| LP swap inside a move | 10% | 25% | 50% |
| Rebalance swap | 10% | 25% | 50% |
| Hedge (paper only, not used on chain) | 25% | 50% | 75% |
| LST stake/unstake | 5% | 10% | 20% |

A range move by the agent is three instructions: `close_position` → at most one `swap` with job `lp` →
`open_position` with the same width (`WidthNeedsOwner` otherwise). The first range, and any width change, is the
owner's. The cooldown runs from the last `open_position` (and the agent's `increase_liquidity`).

What the agent puts into the pool is limited too. Its close records the value it took out (`move_budget`); its next
`open_position` may deposit that plus the LP share of the vault's idle value, and `increase_liquidity` only the LP share
of the vault. The owner stepping in ends the move and clears the budget: closing, withdrawing, or changing the agent, a
tier, a cap, the limits or the pause. So the agent cannot put the whole vault, or the owner's new deposit, into the pool.

The vault is valued in token B raw units at the pool price: idle A and B, the position's amounts (pass `position`),
and LST at the stake pool's own ratio (pass `vault_lst` and `stake_pool`). Leaving optional accounts out only makes the
agent's limit smaller.

## Reference price

Every agent action takes the executor's off-chain reference (CoinGecko) as an argument: `{ sqrt_price_x64, observed_at }`
in the pool's units (`referenceSqrtPriceX64` in the client). There is no oracle on chain.

- `StaleReference`: missing, older than the vault's `max_reference_age_secs` (default 120 s), or more than 60 s in the
  future.
- `ReferenceMismatch`: the pool price is more than `max_reference_deviation_bps` (default 200) away from it, or the
  reference is outside the prices a whirlpool can have.
- The agent's swap price limit is held inside that band.

The reference comes from the executor, which also holds the agent key, so it is trusted the way the agent key is. The
checks catch a stale or wrong price and a pool that is off the market; they do not stop someone holding the agent key
who moves the pool and passes a matching reference. What such a key can do stays inside the tier limits above (share
per action, cooldown, width and shift). A signed or on-chain price (for example Pyth) would remove that trust.

## Errors

The first five are the named ones the executor and the sign screen use; the rest follow in order (see
`client/idl/familiar_vault_errors.ts`).

| Code | Name |
|---|---|
| 6000 | `OverTierLimit` |
| 6001 | `CooldownActive` |
| 6002 | `ProgramNotAllowed` |
| 6003 | `StaleReference` |
| 6004 | `WidthNeedsOwner` |

`errorFromLogs(logs)` reads the vault's own error from a failed transaction's logs (and `null` when Orca or the stake
pool failed inside the call).

## Test

```sh
pnpm -C sol/program test         # client tests, cargo unit tests, then anchor test on a local validator
pnpm -C sol/program test:client  # client tests only (no Solana toolchain needed)
pnpm -C sol/program idl          # anchor build, then copy the IDL and types into client/idl
```

`test` needs the Solana CLI and Anchor (`anchor test --validator legacy`). Without them it warns and skips the program
tests (CI has no Solana toolchain); `FAMILIAR_REQUIRE_ANCHOR=1` makes that an error. The validator uses RPC 8911,
faucet 9911, gossip 8011 and ports 8100-8130, and clones Orca Whirlpool, Orca's devnet config and tick-spacing-64 fee
tier, SPL Stake Pool and Memo from devnet. A throwaway localnet wallet is created in `.anchor/` (ignored by git).

Compute units the tests measured (most per instruction, `opt-level = "z"` build): `open_position` 115k, `create_vault`
108k, `swap` 104k, `stake` 93k, `unstake` 85k, `close_position` 84k, `increase_liquidity` 59k, the rest under 40k. A
range move in one transaction (close, swap, open) uses about 300k; give it a compute limit of 400k.

## Adapter: `SolanaVaultProgram`

`@familiar/sol-program/vault-program` implements sol/agent's `VaultProgram` port (`sol/agent/src/ports.ts`) over RPC
with `@solana/kit`. The port's types are repeated in the same shape, so this package does not import sol/agent.

```ts
const vaults = new SolanaVaultProgram({ rpc: "https://api.devnet.solana.com", agent: AGENT_SECRET_BASE58 });
await vaults.list();                                   // vault addresses whose agent is this key
await vaults.read(vault);                              // VaultState; throws when the RPC fails
await vaults.read(vault, { view: true });              // screens: the last good state instead, with its readAt
const tx = await vaults.prepare(vault, action, "agent", reference);  // or "owner", null for a signature request
await vaults.simulate(tx);                             // { ok, units } or { ok: false, programError, message, logs }
await vaults.send(tx);                                 // the agent's own transactions only
await vaults.confirmOwnerTx(signature, { vault, owner, action, after: request.createdAt });
```

| Port action | Program instructions |
|---|---|
| `move_range` | `close_position` → `swap` (job `lp`) → `open_position`, one transaction, compute limit 350k (303k measured); with `swap: false`, `close_position` → `open_position` |
| `close_range` | `close_position` only, compute limit 150k (about 80–95k measured): out of the pool, the position's tokens and fees left idle |
| `swap` | `swap` (job `rebalance`); `amountUsd` in token units at the reference price (the pool price for the owner) |
| `stake`, `unstake` | `stake` (lamports of idle wSOL), `unstake` (pool tokens worth that SOL at the stake pool's ratio) |
| `set_tier` | `set_tier` |

- Pairs: a vault is a base token and a USD token, SOL/USDC or a pair without SOL such as JUP/USDC (DES-991; the
  program takes any two plain SPL Token mints, not Token-2022). The base is SOL when the pool has it, otherwise the
  token not in the `usdMints` option (default `DEFAULT_USD_MINTS`: mainnet USDC and our devnet test USDC). The port
  keeps its SOL names and they mean the base token: `mints.sol`, `holdings.lpSol`/`idleSol`, `sell_sol`/`buy_sol`,
  `price` and ranges in USDC per base token, the reference quote in USD per base token. `decimals` gives
  `{ base, quote }` from the vault's mints. A pool with neither SOL nor one USD token fails to read; `stake` and
  `unstake` need SOL as the base.
- `read`: the vault, its pool, token accounts, position (with uncollected fees from Orca's fee growth), stake pool and
  LST. `price` is USDC per SOL at the pool price; `valueUsd` counts what the program counts (no fees). `range` is
  `{ 0, 0 }` before the owner's first range. `lastActionAt[job]` is the program's cooldown clock (an agent raise
  restarts it) and `readyAt[job]` that plus the cooldown the vault stores for the current tier. `mints.jitoSol` is
  null while no stake pool is set. `holdings.usdc` is the position's USDC plus idle USDC, and `holdings.lpUsdc` the
  position's own (no fees), so the idle part is the difference. Name, deposit, target share and goal come from the
  `extras` option (the agent's store); without it they default to "SOL/USDC" (for a pair without SOL, the base
  mint's first and last four characters, as in "JUPy…DvCN/USDC"), the current value, 0.5 and `{ -0.03, 0 }`.
- Ranges: the owner's is the asked price range widened to tick spacings. The agent's keeps the vault's width around
  the asked centre; a width more than one spacing off is passed as asked, so the program answers `WidthNeedsOwner`.
  A bound within a millionth of a tick of a whole tick counts as that tick, so the price of an aligned tick comes back
  as that tick for either signer, not one spacing wider. A tick array the new range needs is created in the same
  transaction (Orca `initialize_tick_array`, rent paid by the signer).
- Liquidity: a move swaps the tokens on hand to the new range's mix and opens 97% of what that would fit, leaving room
  for the price after its own swap. With `swap: false` it opens what the tokens on hand fit at the pool price and the
  rest stays idle. Closing and reopening in one transaction, it keeps back only 0.5%: a price move before it lands
  changes what the close gives back the same way it changes what the new range takes. The agent's opening from idle
  tokens without a swap (after a `close_range`) has no such offset: a price move against the scarcer token before it
  lands fails it, and the agent tries again at its next meeting. So it opens what the tokens fill at the worse end
  of a 0.1% price band, riding out that move whatever the range's width. What it keeps back grows as the range
  narrows: about 0.9% of the scarcer token for a range 13% either side of the price, 5% for 2%. Once one has fallen
  short of tokens (a program other than the vault, the token program or Orca under it, failed it in simulation,
  preflight or on chain) that vault's next rides out 0.5% (about 4% and 20% kept back), until one lands or an hour
  passes; the vault failing it, a failure before any program runs (the fee payer short of SOL, an expired blockhash)
  and a transaction that does not settle in time do not count. A range too narrow for the wider band keeps the 0.1% one. The adapter keeps this in memory, so a
  restart starts at 0.1% again. Where the band would cut the opening below half of what the tokens fill at today's
  price (a range beside the price with next to none of the other token), it opens that less 0.5% instead, and a step
  into the range fails it rather than opening next to nothing; `reopenLiquidity` is exported for the executor's
  scoring. Other openings from idle tokens (with a swap, or the owner's) keep 3% back. A move the tokens on hand fill nothing of (SOL only and a range
  below or across the price, without a swap) is refused in `prepare` rather than closing the position into an empty
  one.
- Out of the pool and back (DES-991): `close_range` closes the position alone and leaves its tokens and fees idle.
  The agent's needs LP tier 1 or more, the LP cooldown passed and a fresh reference; it does not restart the cooldown
  clock. `read` then gives `positionOpen: false`, the last `range` (the agent's next range is measured from it: same
  width, 1, 2 or 4 widths away by tier) and `moveBudgetUsd`, what the close took out. With no position the agent's
  `move_range` opens from idle tokens: at most `moveBudgetUsd` plus the LP tier share of the idle value (the adapter
  asks for 95% of the share), so it is scaled down to that rather than refused. The owner stepping in (a close,
  withdrawal, or change of tier, cap, agent, limits or pause) clears the budget, leaving only the share. The owner's
  `move_range` with no position opens from all the idle tokens.
- Token maxima: Orca's most of each token for the new position cover what the range takes anywhere within 0.5% of the
  pool price (and 10% over), so a range right beside the price still opens if the price steps into it before it
  lands; the token it then also takes comes from idle. The program bounds the value the agent puts in.
- The adapter serves the vaults its agent key runs; `prepare` refuses any other vault, for the owner's transactions too.
- A move's three steps rarely fit 1,232 bytes. When they do not, the agent key makes the vault's address lookup table
  once (0.0016 SOL of rent on devnet, returned when closed) and later moves, after a restart too, find it again by
  searching the agent's tables. A table missing accounts the vault gained later (a stake pool) is extended, not
  replaced. A failed search stops the move instead of making a second table, and one vault makes one table at a time.
- `prepare(..., "owner", null)` gives an unsigned transaction for the owner's wallet (fee payer = owner). A new
  range's position mint has already signed it, so it cannot be re-dated: it runs out with its blockhash (`expiresAt`,
  about 60 s), and the sign screen asks for a new one (`POST /signatures/:id/tx` calls `prepare` again).
- `send` signs only the agent's own actions on the vault it was prepared for (one the agent key runs): paid by the
  agent; vault instructions only of the agent's kinds (`close_position`, `swap`, `open_position`, `stake`, `unstake`,
  `set_tier`), each with the agent as authority and on that vault, accounts behind lookup tables read from the chain;
  a compute unit limit up to 350k and a priority fee up to the configured one; at most two tick array creations,
  funded by the agent, for the pool the transaction opens a position in.
- `confirmOwnerTx` finds the asked instruction in a confirmed transaction, on this vault, signed by the owner as its
  authority, and matching what was asked: `set_tier` the same job and tier; `swap` a rebalance swap (not a move's LP
  swap) on the same side, buying SOL with exactly the USDC asked, selling SOL within half to double the asked USD at
  the pool price; `stake` exactly the lamports asked; `unstake` pool tokens worth half to double the SOL asked;
  `move_range` a new position at the asked ticks with liquidity, not closed again in the same transaction, and with
  `swap: false` no vault swap in that transaction; `close_range` a close with no position opened after it in the
  same transaction. Vault instructions other programs call (the inner instructions) count as well as the top-level
  ones. Prices are not pinned because a rebuilt transaction prices them again.
  With `after` (the request's time), a transaction from more than a minute before it is a mismatch, so an old
  transaction cannot answer a new request.

## Known limits

- `close_position` does not collect Orca reward emissions, so a pool with active rewards would need it added.
- The stake pool needs its epoch update crank (`UpdateValidatorListBalance`, `UpdateStakePoolBalance`); `stake` and
  `unstake` fail in an epoch the pool has not been updated for.
- The program keypair behind `declare_id!` is local; a deploy under another key re-syncs the ID (`anchor keys sync`)
  and the client's IDL (`pnpm idl`).
- The integration tests use a SOL (A) / USDC (B) pool, like the devnet pool; a pool with SOL as token B is not run
  end to end.
