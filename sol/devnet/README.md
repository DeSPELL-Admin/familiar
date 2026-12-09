# @familiar/sol-devnet

Our SOL/USDC and JUP/USDC pools on Solana devnet and the bot that keeps each on its mainnet CoinGecko price.

Devnet has no usable SOL/USDC liquidity, so we make our own: a test USDC token, an Orca Whirlpool SOL/USDC pool and
one wide background liquidity position. Devnet pool volume is never used for scores; fees and LVR come from mainnet
data (sol/data). The pool only has to sit at the right price so the vault's moves execute at real-looking prices.

| File | What it does |
|---|---|
| `scripts/local-validator.sh` | Local validator with the Orca Whirlpool and SPL Stake Pool programs, Orca's devnet config and its tick-spacing-64 fee tier cloned from devnet |
| `src/setup.ts` | Creates test USDC, the pool at the CoinGecko price and the background position; prints `POOL=<address>` and writes the record |
| `src/jup-setup.ts` | Creates test JUP and the JUP/USDC pool (same Orca tier, same test USDC) at the CoinGecko JUP price, with its background position; prints `JUP_POOL=<address>` |
| `src/pair.ts` | `requirePair(cluster, "sol" \| "jup")`: either pool as one shape (`PoolPair`: mints, decimals, fee rate, tick spacing, CoinGecko id) |
| `src/bot.ts` | The price-follow bot: every 10 s, swap the pool back to CoinGecko's SOL/USD (or JUP/USD with `--pair jup`) when the gap is over 0.15% |
| `src/drift.ts` | `readDrift()`: the live gap between the pool and the reference, for the council (and a CLI that prints it) |
| `src/nudge.ts` | One big test swap that pushes the pool off its price (to check the bot and scene 2e) |
| `src/report.ts` | Sums up the bot's log: ticks, swaps, largest gap |
| `src/stake-setup.ts` | Creates our test JitoSOL: an SPL Stake Pool with its own pool mint, its ratio set to Jito's mainnet pool ratio; prints `STAKE_POOL=<address>` |
| `src/stake.ts` | `ratio` (what `StakePool.poolRatio()` returns), `deposit --sol`, `withdraw --jitosol`, `update` |
| `src/stake-ratio.ts` | `createStakePoolReader()`: sol/agent's `StakePool` port, reading SOL per test JitoSOL from the chain |

## Run it locally

```sh
pnpm -C sol/devnet validator -- --reset          # terminal 1: RPC 127.0.0.1:8921
node sol/devnet/src/setup.ts --cluster localnet  # POOL=...
node sol/devnet/src/bot.ts --cluster localnet --minutes 10 --http 8941
node sol/devnet/src/nudge.ts --cluster localnet --pct 2.6   # in another terminal: the next tick pulls it back
node sol/devnet/src/report.ts --cluster localnet
```

The local key, the pool record (`test-ledger/familiar-localnet.json`) and the bot log (`test-ledger/familiar-follow.log`)
live in the ledger folder, so `--reset` starts everything over. Ports can be moved with `SOL_RPC_PORT` and friends
(see `.env.example`).

## Devnet

The same scripts with `--cluster devnet` and the devnet key passed through `--env-file`:

```sh
node --env-file=<file with SOLANA_PRIVATE_KEY> sol/devnet/src/setup.ts --cluster devnet --sol 2
node --env-file=<file with SOLANA_PRIVATE_KEY> sol/devnet/src/bot.ts --cluster devnet
```

Setup writes `deployments/devnet.json`, which is committed so the other packages find the pool.
Created 2026-12-08 with `--sol 2` (2.011 SOL spent):

| | Address |
|---|---|
| Pool (SOL/USDC, 0.20%) | `J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y` |
| Test USDC | `8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT` |
| Background position (40.01 – 90.02) | `Dotg3tZDxojt1ZQNjnBUKpw4qrfHRRH9s6ti6ibGh3fq` |
| Authority (holds the position and the USDC supply) | `7CDaQ4zG2JTVkVSN3D1RpjVdmRzNnoGzWwXEYa3EHsz9` |

The pool follows the reference only while the bot runs with the authority key.

SOL it needs: the background liquidity (`--sol`, default 2) plus about 0.03 SOL of rent and fees (mint, pool, vaults,
tick arrays, position): 0.031 SOL measured on the local validator (`SOL spent` line). The balance check asks for
`--sol` + 0.1. The bot also needs spare SOL to sell when SOL falls: a
20% drop takes about 0.65 × the position's SOL. Each swap costs the 0.000005 SOL network fee.

## Choices

- **Orca's devnet config, tick spacing 64.** Only Orca's admin can create a WhirlpoolsConfig, and Orca's devnet config has
  no 0.30% fee tier: its tick-spacing-64 tier charges 0.20%. We use that tier, which has the tick grid of Orca's 0.30%
  pools on mainnet. Scores do not use either fee for the flow: they read Orca's main SOL/USDC pool on mainnet
  (`Czfq…44zE`, 0.04%) and price its volume at its own 0.04%; our pool's 0.20% is only the swap fee a move pays (see
  `sol/data/README.md`).
- **Test USDC with a fixed supply.** One billion units are minted to the setup key, then the mint authority is
  removed; there is no freeze authority. So the token passes the vault's token safety check (live mint or freeze
  authority blocks).
- **SOL is token A**, as on mainnet: the USDC mint key is drawn until it sorts after wrapped SOL, so pool prices read
  USDC per SOL.
- **Background position from price ÷ 1.5 to price × 1.5.** About five times the depth of a full-range position for the
  same SOL; it covers a ±40% SOL move. Past that, run setup again with `--force`.

## JUP/USDC (DES-991)

A second pool, so a vault can run on a long-tail token too. Same Orca config and tick-spacing-64 tier as the SOL pool
(0.20% on devnet), quoted in the same test USDC, with its own price-follow bot following CoinGecko's
`jupiter-exchange-solana`. Scores use Orca's mainnet JUP/USDC data, never this pool's volume.

```sh
node sol/devnet/src/jup-setup.ts --cluster localnet           # after setup.ts; JUP_POOL=...
node sol/devnet/src/bot.ts --cluster localnet --pair jup --http 8951
node sol/devnet/src/nudge.ts --cluster localnet --pair jup --pct 2.6
node sol/devnet/src/report.ts --cluster localnet --pair jup
```

- **Test JUP**: classic SPL Token (the vault program takes no Token-2022), 6 decimals like mainnet JUP, one billion
  minted to the setup key, then no mint and no freeze authority, like the test USDC. The mint key is drawn until it
  sorts before the test USDC, so JUP is token A and prices read USDC per JUP, as in Orca's mainnet pool.
- **Same depth as the SOL pool**: `--usd 120` of JUP on devnet (the SOL pool's 2 SOL at its $60 start; localnet
  6000, its 100 SOL) from price ÷ 1.5 to × 1.5, so a bot swap moves both pools alike. Both tokens are ours, so the position costs no SOL; setup costs rent and
  fees only (0.0114 SOL on devnet, three transactions).
- **The bot's swaps** are capped at `--max-usd` (devnet 30, the size of a 0.5 SOL swap at $60) of JUP, and 1.5× that
  in USDC. Its log is `logs/follow-devnet-jup.log`.
- `--jup-mint <address>` reuses a test JUP mint an earlier run made (checked on chain first, including that the key
  holds its supply), for a run cut off after the mint landed. If that run also made the pool, setup reuses the pool
  and only opens the position. A recorded JUP pool quoted in another test USDC than the SOL pool's (after
  `setup.ts --force`) stops setup; `--force` makes a new one.
- **On the VM** the `sol-bot-jup` service (sol/deploy/compose.yaml) runs it with the same key file as `sol-bot`.
  Without `COINGECKO_API_KEY` it asks CoinGecko every 60 s instead of 30, so both bots keep to the old keyless rate.

On devnet (created 2026-12-09; record in `deployments/jup-devnet.json`):

| | Address |
|---|---|
| Pool (JUP/USDC, 0.20%) | `CjfmEj24LQozM5vC1Nc7bZCSXTwLPXQTyuLqwrNLFXGP` |
| Test JUP | `4VkoTajARVFVcRVUP1iZbfhGieyuk5WxL65XmodVuLCb` |
| Background position (0.1339 – 0.3013) | `2jNsuR14MNb7QaFdkC4aJgkQsXu7uJNTEijho7xK1J8L` |
| Authority (holds the position, the JUP supply and the test USDC) | `7CDaQ4zG2JTVkVSN3D1RpjVdmRzNnoGzWwXEYa3EHsz9` |

## For the council (sol/agent)

```ts
import { readDrift, requireDeployment } from "@familiar/sol-devnet";

const reading = await readDrift({ deployment: requireDeployment("devnet"), reference /* optional: sol/data's price */ });
// reading.driftPct (signed, %), reading.status: "blocked" (over 2%) | "stale-reference" | "drifting" | "in-sync",
// reading.guardBlocks (blocked or stale-reference), reading.bot: { lastTickAt, ageSec, late, lastSwapAt, ... } | null
if (reading.guardBlocks) { /* Nyx: our devnet pool is off the reference (or we can't tell), nothing moves alone */ }
```

`readDrift` throws only when the pool can't be read or there is no reference at all (no fresh bot price and
CoinGecko fails with no older bot price to fall back on). Treat a throw as `guardBlocks`.

For the JUP pool, or either pool through one shape:

```ts
import { readDrift, requirePair } from "@familiar/sol-devnet";

const jup = requirePair("devnet", "jup"); // { pool, mintA, decimalsA, mintB, decimalsB, feeRate, tickSpacing, coinId, ... }
const reading = await readDrift({ deployment: jup }); // reads the JUP bot's log, and CoinGecko's JUP price if needed
```

`bot.ts --http <port>` serves the same reading at `GET /drift`. `readDrift` reads the bot's log from this machine, so
the agent and the bot should run on the same host; elsewhere `bot` is just `null` and the gap is still read live.

## Test JitoSOL (DES-968)

Idle vault SOL goes into JitoSOL. Devnet has no Jito pool, so we run our own SPL Stake Pool (program
`SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy`, the program Jito's pool runs on) and call its pool token test JitoSOL.

```sh
node sol/devnet/src/stake-setup.ts --cluster localnet          # STAKE_POOL=...
node sol/devnet/src/stake.ts deposit --cluster localnet --sol 0.5
node sol/devnet/src/stake.ts withdraw --cluster localnet --jitosol 0.2
node sol/devnet/src/stake.ts ratio --cluster localnet   # tool "solana.stake_pool.localnet" on a local validator
```

- **The ratio copies Jito's.** Setup reads Jito's mainnet pool account (`Jito4APy…Awbb`, a read, no transaction) and
  sets our pool to the same SOL per JitoSOL: the reserve starts with `--seed` SOL (devnet 0.05) minted 1:1 to the
  manager, then `seed × (ratio − 1)` SOL is sent to the reserve and `UpdateStakePoolBalance` counts it as rewards.
  So the depeg check (CoinGecko's JitoSOL/SOL market price against the pool ratio) compares like with like.
  On devnet this costs `seed × ratio` + about 0.012 SOL of rent: about 0.08 SOL.
- **No validators, no fees.** Every deposit stays in the reserve, so the ratio does not move and `WithdrawSol` can
  always pay out (the vault can take SOL back when the LP needs it). Mainnet Jito's ratio grows about 0.02% a day;
  ours stays where setup put it, far under the 0.5% depeg line for the length of the hackathon.
- **Update once per epoch.** `DepositSol` and `WithdrawSol` fail with `StakeListAndPoolOutOfDate` until
  `UpdateStakePoolBalance` has run in the current epoch. `stake.ts` always puts it first (no signer, no fee, harmless
  to repeat, and an epoch can turn while a transaction is in flight); the vault program should do the same before
  its CPI, or something runs `stake.ts update` each epoch.
- Instructions are encoded in `src/stake-pool.ts` from the program's source: the JS client `@solana/spl-stake-pool` has
  no Initialize and is built on web3.js v1. The program on devnet leaves `pool_token_supply` at 0 after Initialize and
  fills it from the mint on the next update, so setup runs one update before topping up.

On devnet (created 2026-12-08, 0.0705 SOL spent; record in `deployments/stake-devnet.json`):

| | Address |
|---|---|
| Stake pool (ratio 1.315573) | `32eBnkov7JATom3nLbJHnSrnKguDEobUk41AN8V2hiW7` |
| Test JitoSOL mint | `8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c` |
| Withdraw authority (PDA, mints test JitoSOL) | `8ML6XcYtGcYk14osY76eLvRCKHZT4qBex8Tdp4Ayb1ry` |
| Reserve stake | `Aur3YB5mDrZkpo4LzjXrxdsic46NbFaD3HPg46EFrshq` |
| Validator list | `Em7LJrLkVZCz1DdndB72bbXSXUCDrMEm7NcM3MsWwjmy` |
| Manager fee account | `H4CVBU3zsCcRVRgFbXDhCnBT5zziZQiEiqoYX1a294XK` |

For the council:

```ts
import { createStakePoolReader } from "@familiar/sol-devnet";

const stake = createStakePoolReader();            // reads deployments/stake-devnet.json
const { data: ratio } = await stake.poolRatio();  // SOL per test JitoSOL, null while there is no pool
```

Accounts for the vault program's `DepositSol` CPI, in order: stake pool (w), withdraw authority, reserve stake (w),
SOL from (w, signer), pool tokens to (w), manager fee account (w), referral account (w; the manager fee account),
pool mint (w), system program, token program. All addresses are in the stake pool record.

