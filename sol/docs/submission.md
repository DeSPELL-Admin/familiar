# Submission draft

Text to paste into the Superteam Earn submission form for the "Long Tail" hackathon (Trading track). A person submits
it; nothing here has been entered into the form. Fill the `‹…›` fields at submission time.

> **Check before submitting.** This text describes the app with its parts joined. On 2026-12-08 several are not yet
> (see "Status" in `sol/README.md`): the agent's scores and track record are demo numbers, it does not stake, vault
> creation and Phantom signing in the web app are simulated, and the derivatives signals have no history yet. Every
> claim marked † below holds only once that part is wired; drop or soften the ones that are not before pasting.

## Project name

Familiar on Solana

## One line

Three AI agents run your Orca LP position on Solana devnet, each job with its own earned autonomy tier that an Anchor
program enforces, and every decision is scored on CoinGecko mainnet data against simply holding.

## Links

- Repository: `‹public repository URL›` (the Solana version is in `sol/`; start at `sol/README.md`)
- Demo video: `‹video URL›`
- Live app: `‹app URL, once deployed›`
- Vault program on devnet: `9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y`
  (https://explorer.solana.com/address/9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y?cluster=devnet)

## Description

Concentrated liquidity earns fees only while the price stays in range, so an LP position needs someone to watch it,
move it, rebalance it and protect it. Handing that to a bot means trusting it with everything. Familiar hands it to
three AI agents instead, with as much freedom as they have earned.

- **A Solana program holds the funds.** The `familiar_vault` Anchor program owns the Orca Whirlpool position NFT and
  the vault's tokens. The agent key can only call Orca and the SPL Stake Pool, within each job's tier share of the
  vault, after a cooldown, at the same range width, and with a fresh reference price close to the pool price. Money
  leaves only to the owner. Anything more needs the owner's signature, and the program rejects the transaction without
  it (`OverTierLimit`, `CooldownActive`, `WidthNeedsOwner`).
- **Autonomy per job.** Moving the range, rebalancing, a paper hedge of the LP, and putting idle SOL into JitoSOL each
  have their own tier from 0 to 3 under the owner's cap. A job goes up one step after beating its baseline in 4 of its
  last 5 results and down one step after a single loss over 1%.
- **A council, not one model.** † Lumen reads the market, Nyx reviews and objects, Kit picks. Agents never write
  numbers: every number is a fact from a tool with its source and fetch time, and an answer that invents one falls
  back to cautious rules.
- **Honest numbers.** Every number on screen is tagged Devnet (a real devnet transaction), Mainnet data (calculated
  from CoinGecko) or Paper (calculated only). † Every meeting and tier change is written to a Memo on devnet.

This Solana version is new work started on 2026-12-08, in its own folder (`sol/`). An earlier Ethereum version of
Familiar (started 2026-12-04) lives at the repository root and shares no code with it.

## How CoinGecko data drives the product

CoinGecko is the product's view of the market; without it the agents have nothing to decide on.

| CoinGecko data | What it decides |
|---|---|
| Pool OHLCV (30 days of 15-minute candles, Orca's main SOL/USDC pool) | † Fees, LVR and move cost of each candidate range, the range backtest, whether a move beats holding; the rebalance and LST scores; the paper hedge's price path |
| Pool trades | Realized LVR as a five-minute markout on each trade, next to the expected LVR |
| Simple price | The reference price every agent instruction carries and the program checks; the price our devnet pool is kept on |
| Derivatives (SOL perps on Hyperliquid, Drift, GMX Solana and more) | Funding and open interest: the paper hedge's funding cost; † signals that wake the council and make it more careful (they need history CoinGecko does not keep, which our samples build up) |
| Token info | Token safety before a vault is made and before every meeting: mint and freeze authority (checked against the chain), honeypot flag, GT score |
| JitoSOL/SOL market chart | The staking yield of idle SOL and the depeg check against the stake pool's own ratio |

## Against the judging criteria

| Criterion | How Familiar meets it |
|---|---|
| Useful | LPs get range management, rebalancing, hedge sizing and idle-SOL staking without giving a bot their funds: limits live in the program, and the owner can pause, cap or withdraw at any time. |
| CoinGecko data drives the product | † Every decision is a score computed from CoinGecko data (table above); † outside signals from CoinGecko wake the council. The UI says "Data provided by CoinGecko" and tags each number's source. |
| Works end to end (README) | `sol/README.md` runs the app locally with one `docker compose up`; offline unit tests run on recorded CoinGecko answers, and the program's tests on a local validator with Orca and the stake pool. Devnet addresses for the pool, test USDC and the stake pool are in the README. |
| Solana integration | Anchor program with CPI into Orca Whirlpool and the SPL Stake Pool, a PDA vault that owns the position NFT, † Phantom signing, a Memo log on devnet, and our own devnet pool kept on the CoinGecko price by a bot. |
| Design and demo | Three characters with distinct roles, per-job autonomy cards, a signature screen that shows the program error the owner's signature avoids. Video: `‹video URL›`. |

## Known limits (say them up front)

- Devnet only: no mainnet transactions, and the hedge is paper (no perp orders).
- At Orca's main pool fee (0.04%), moving the range rarely beats holding; on the 30 days scored on 2026-12-08
  (`pnpm -C sol/data score`) every move scored below holding. A move happens only when the score says it pays.
- JitoSOL's yield is about 3.8% a year on CoinGecko's 30-day ratio, so staking idle SOL pays only when it stays idle for
  about 10 days.
- The funding and open-interest change signals need history CoinGecko does not keep; they fill in as our samples build up.

<!-- Sources for the numbers above: tier rules from sol/agent/README.md; 0.04% and 0.20% fees from sol/data/README.md and
     sol/devnet/deployments/devnet.json (feeRate 2000); "held" and 3.78% / 9.8 days from qa-evidence DES-964
     01-score-table.txt (2026-12-08T11:19:52Z); started dates from the DES-960 decision comment. -->
