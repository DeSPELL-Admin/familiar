# Familiar on Solana

**Three AI agents run your Orca LP position on Solana devnet inside limits your vault program enforces. Each job has
its own autonomy tier: range moves, rebalancing, a paper hedge, and parking idle SOL in an LST. Every decision is scored
on CoinGecko mainnet data against simply holding.**

Built for the Superteam × CoinGecko "Long Tail" hackathon (Trading track).

**Live:** <https://sol.familiar.despell.io> (devnet; the web app, the agent, the price-follow bot and the signals
sampler on one VM, see [Deploy](#deploy)). There the council talks through Claude (`SOL_AGENT_MODEL=claude`; Kit's line
is written by rules when no job clears its bar), every vault meets at least every 60 minutes, the New vault pool cards
show the mainnet pool's CoinGecko numbers (`GET /pools`), and the agent's records are kept across restarts.

> **What is new.** Familiar started on 2026-12-04 as an Ethereum app (Uniswap v4 on Unichain and Hedera; the repository
> root). This Solana version is a new, separate part built from **2026-12-08** in `sol/`: a new Anchor program, CoinGecko
> data layer, devnet pool, agent council and web app. It shares no runtime code with the Ethereum version.

## What is real and what is calculated

Every number on screen carries one of these tags.

| Tag | What it means | Examples |
|---|---|---|
| **Devnet** (green) | A real transaction or account on Solana devnet | Our Orca Whirlpool SOL/USDC pool, the price-follow bot's swaps, our SPL Stake Pool (test JitoSOL), the Memo log of each meeting |
| **Mainnet data** (lilac) | Calculated from CoinGecko's mainnet market data; nothing is sent to mainnet | Fees, LVR and move cost for each candidate range (30 days of Orca SOL/USDC candles), JitoSOL yield, funding and open interest, token safety |
| **Paper** (yellow) | Calculated only; no order exists anywhere | The LP hedge: a short sized against the LP's SOL, with funding and cost, scored against the unhedged LP |
| **Demo** (grey) | Fixed sample numbers, shown where a live source is not wired yet | Screens still running on design data, the in-memory demo vault until the agent is wired to the deployed program |

No mainnet transaction is ever sent. Devnet pool volume is never used for scores: our devnet pool exists so the vault's
moves execute at a real-looking price.

## Status (2026-12-08)

The parts are joined. The agent's defaults are still the demo (an in-memory vault and demo numbers); the live setup is
`SOL_AGENT_PROGRAM=chain`, `SOL_AGENT_DATA=coingecko` and the agent key in `SOL_AGENT_PRIVATE_KEY`. A devnet rehearsal
ran on that setup on 2026-12-08 (see [the rehearsal](#devnet-rehearsal-2026-12-08)), and the site above runs it.

| Part | Today | Not yet |
|---|---|---|
| Vault program | Deployed on devnet. The agent lists the vaults whose agent is its key, reads them, and builds, simulates and sends the program's instructions; the web app's New vault sends its two Phantom transactions to it | |
| Our pool, bot, stake pool | On devnet; the bot keeps the pool on the CoinGecko price (running on the VM since 2026-12-08). New vault sets the stake pool (`set_stake_pool`) when the LST tier is above 0 | |
| Scoring on CoinGecko data | With `SOL_AGENT_DATA=coingecko` each meeting's move, rebalance, hedge and LST tables come from sol/data on mainnet data, and each action is scored against its baseline 24 h later | |
| Outside signals | Checked every 5 minutes; a funding, open-interest or volatility signal wakes the council | The open-interest and funding-average signals need our own derivatives samples (the VM's sampler, every 5 minutes) to cover their window |
| Memo log | Every meeting and tier change written on devnet by the agent key | |
| Owner signature | An action over its tier becomes a request; the vault screen fetches a fresh transaction, the owner signs it in Phantom and the agent confirms it against the chain. Run end to end on a local validator (`pnpm -C sol/agent test:validator`) and once on devnet with a forced move (rehearsal below) | No move has cleared its bar on devnet, so the only devnet request so far was forced; that one was signed with a test key from a script, not Phantom |
| Council | Scripted answers by default (no model calls); `SOL_AGENT_MODEL=claude` with `ANTHROPIC_API_KEY` uses Claude, as the live site does since 2026-12-08. Kit's line is written by rules when no job clears its bar. Each vault meets at least every 60 minutes (`SOL_AGENT_MEETING_EVERY_MINUTES`) | |
| Web app | Start, New vault (pool cards with the mainnet pool's CoinGecko volume, TVL and trades from `GET /pools`), the vault screen (meetings, Memo links, signature requests) and Track record, read from the agent through the site's proxy | Track record's value path over time and the paper hedge's results |
<!-- Sources: sol/agent/src/main.ts and config.ts (demo defaults, chain and coingecko modes), sol/web/components/
     live-vault-screen.tsx and new-vault-flow (Phantom transactions; set_stake_pool in lib/devnet-vault-client.ts),
     record-screen.tsx ("come once the agent records the vault's value over time"), the 2026-12-08 devnet rehearsal
     (qa-evidence DES-974/rehearsal) and its local validator run (04-owner-signature-local-validator.txt, 2 of 2 pass). -->

## How it fits together

```mermaid
flowchart LR
  subgraph Browser
    W["sol/web<br/>Next.js + Phantom"]
  end
  subgraph VM["Server (Docker compose)"]
    A["sol/agent<br/>council: Lumen · Nyx · Kit<br/>executor"]
    B["sol/devnet bot<br/>keeps the pool on the<br/>CoinGecko price"]
    D["sol/data<br/>CoinGecko client + scoring"]
  end
  CG[("CoinGecko API<br/>mainnet data")]
  subgraph Devnet["Solana devnet"]
    P["familiar_vault<br/>(Anchor program)"]
    O["Orca Whirlpool<br/>SOL / test USDC"]
    S["SPL Stake Pool<br/>test JitoSOL"]
    M["Memo log"]
  end
  W -- "/api/agent (reads; writes need the owner)" --> A
  W -- "owner signs: create, deposit, cap changes" --> P
  A --> D --> CG
  B --> CG
  A -- "agent key: moves inside the tier" --> P
  A -- "one Memo per meeting and tier change" --> M
  P -- "CPI" --> O
  P -- "CPI" --> S
  B -- "swaps back to the reference" --> O
```

- **The program** (`sol/program`) holds the funds. It lets the agent key call only Orca and the stake pool, within the
  job's tier share of the vault, after the job's cooldown, at the same width, and with a fresh reference price close to
  the pool price. Money leaves only to the owner. A width change, a cap raise or anything over the tier needs the
  owner's signature (`OverTierLimit`, `CooldownActive`, `ProgramNotAllowed`, `StaleReference`, `WidthNeedsOwner`).
- **The council** (`sol/agent`) meets over a vault: Lumen reads the market and the scores, Nyx reviews each plan and
  can object, Kit picks. Agents never write numbers: every number is a fact from a tool, with its source and fetch
  time. Inside the tier the executor sends the instruction with the agent key (a fee payer that cannot withdraw); over
  it, the owner gets a signature request.
- **Tiers per job.** LP range, rebalance, LST and the paper hedge each have their own tier 0–3 under the owner's cap.
  A job goes up one step after beating its baseline 4 times in its last 5, and down one step after one loss over 1%.

## CoinGecko data and where it is used

All calls go through `sol/data` (`CoinGeckoClient`, with cache and rate limits). Keyless, Demo and Analyst keys all
work; Analyst adds full trade history (see [`data/README.md`](data/README.md)).

| CoinGecko endpoint · tool tag | Used for |
|---|---|
| Pool OHLCV<br>`/onchain/…/pools/{pool}/ohlcv/{tf}`<br>`coingecko.pool_ohlcv` | 30 days of 15-minute candles of Orca's main SOL/USDC pool: the range backtest, volatility, fees and LVR of each candidate range (`move_economics`), the rebalance and LST scores, the paper hedge's price path |
| Pool trades<br>`/onchain/…/pools/{pool}/trades` (Analyst: `/trades/range`)<br>`coingecko.pool_trades` | Realized LVR as a five-minute markout on each mainnet trade, next to the expected LVR (`markout`) |
| Simple price<br>`/simple/price`<br>`coingecko.simple_price` | The reference price: every agent instruction carries it, the program checks it, and the devnet bot keeps the pool on it. The "CoinGecko ref · 12s ago" chip |
| Derivatives<br>`/derivatives`<br>`coingecko.derivatives` | SOL perpetuals on Hyperliquid, Drift, GMX Solana and more: funding and open interest: the paper hedge's funding cost, and signals that wake the council (once history builds up) and only make it more careful |
| Token info<br>`/onchain/…/tokens/{address}/info`<br>`coingecko.token_info` | Token safety before a vault is made and before every meeting: mint and freeze authority (checked against the chain), honeypot flag, GT score |
| Market chart<br>`/coins/jito-staked-sol/market_chart`<br>`coingecko.market_chart` | JitoSOL/SOL ratio for 30 days: the staking yield, and the market ratio for the depeg check against our stake pool's own ratio (its 6-hour median: on at 0.5% under, off under 0.25%) |

Data provided by CoinGecko.

## On-chain addresses (Solana devnet)

| | Address |
|---|---|
| `familiar_vault` program | [`9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y`](https://explorer.solana.com/address/9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y?cluster=devnet) ([deploy transaction](https://explorer.solana.com/tx/5jGi69Hzfy8sV17eQPoSTaMQm6YG8tY3HLNk9te75ERiSU3QHSwurXaoukJWRYxNLqkaqgDarNcveMy8avToLr2G?cluster=devnet)) |
| Program data account | `4PCVxGG73CYfeishCRUQGrkNQFJCM1eDsAwe9EuRhqgx` |
| Our Orca Whirlpool SOL/USDC pool (0.20%, tick spacing 64) | [`J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y`](https://explorer.solana.com/address/J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y?cluster=devnet) |
| Test USDC mint (fixed supply, no mint or freeze authority) | [`8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT`](https://explorer.solana.com/address/8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT?cluster=devnet) |
| Our SPL Stake Pool (test JitoSOL, ratio set to Jito's mainnet ratio 1.315573) | [`32eBnkov7JATom3nLbJHnSrnKguDEobUk41AN8V2hiW7`](https://explorer.solana.com/address/32eBnkov7JATom3nLbJHnSrnKguDEobUk41AN8V2hiW7?cluster=devnet) |
| Test JitoSOL mint | [`8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c`](https://explorer.solana.com/address/8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c?cluster=devnet) |
| Orca Whirlpool program | `whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc` |
| SPL Stake Pool program | `SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy` |
| Memo program | `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr` |
<!-- Sources: program ID and deploy signature from the DES-961 devnet deploy (read back with getAccountInfo and
     getSignatureStatuses on 2026-12-08: executable, upgradeable loader, finalized at slot 530817204);
     devnet/deployments/devnet.json (pool, test USDC, created 2026-12-08T11:09:45Z) and
     devnet/deployments/stake-devnet.json (stake pool, mint, initialRatio 1.315573095754, created 2026-12-08T11:19:50Z). -->

The full records, with the pool's background position and the stake pool's other accounts, are in
[`devnet/deployments/`](devnet/deployments) and [`devnet/README.md`](devnet/README.md).

### Devnet rehearsal (2026-12-08)

One vault made and run end to end on devnet, with a test owner key and the agent on the live setup above.

| Step | Result |
|---|---|
| Vault | [`FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ`](https://explorer.solana.com/address/FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ?cluster=devnet) on our pool, caps LP 2 · rebalance 2 · hedge 3 · LST 0, every tier 0 |
| Owner: create_vault | [`35pQ5bJH…8GdF6ee3`](https://explorer.solana.com/tx/35pQ5bJHTrSwuZpNSeqWjqP51FaL77heZZizEaJBgVgiXmkBxc2fZ3toaSoyLJn6mLH5nQivSXFC711Y8GdF6ee3?cluster=devnet) |
| Owner: deposit + open_position (0.1 SOL + 6.1 test USDC, range 56.78–62.76) | [`V7NSPy3M…P9VWvb2cs`](https://explorer.solana.com/tx/V7NSPy3M5EEbH2Wq175EnezXEPDFsXdk9PShXpMez8QHr7k8ViWtfifH25AJamNCiFeh3wjSZBmcWMP9VWvb2cs?cluster=devnet) |
| Meeting #1: every job held | Memo [`4CCVMMsa…Pqn48npC8X`](https://explorer.solana.com/tx/4CCVMMsarmQWHW2TkakBhnNy9FpvpSnYwfLmgkoi7DBapySbZDNbe4NPc81W15ChPrhjEqhRUQWPMeqKn48npC8X?cluster=devnet) |
| Owner: range moved to 64–68, out of the price (59.7) | [`56pvuokN…YNQFUnSGZU`](https://explorer.solana.com/tx/56pvuokNchEt74PuTDfT6ES5gN5TERn91PNgpsNdMWtTHLymwH6YmbkA84cEYbYFQLJbM1mkF1xNSNYNQFUnSGZU?cluster=devnet) |
| Meeting #2: every job held again | Memo [`61JNXci5…bXJn1y2TA69`](https://explorer.solana.com/tx/61JNXci5Ed4WC4mnHtn3gG4YMkCn55H7jbRhciioxAqLP3nmCR9VRJnWzM2Lb2VPB8f8NyAqMGYFZbXJn1y2TA69?cluster=devnet) |
| Meeting #3, forced (rehearsal): LP move_range, $5.71 over LP Tier 0's $0 → signature request (`OverTierLimit`) | Memo [`3huR8Xug…GRabTc3J`](https://explorer.solana.com/tx/3huR8XugwoR5A4zDwxEfZETdqpS2C2tQeM8oyogPNvfnf9rh35pEyVyDRVcxgkx5ZisxFGhqRrSFK9gmRGabTc3J?cluster=devnet) |
| Owner: signed the request's transaction (range 63.81–68.03 → 56.50–60.62); the agent checked it on chain and marked it signed | [`34XxQPar…6JM37aMVKnUvQ`](https://explorer.solana.com/tx/34XxQParszg7DFpL7W128E2ZS6oe2VYGVMg1SS2gRAiLXPFsK4FYoSjVzBtKNExoJVU8yWqe6DK6JM37aMVKnUvQ?cluster=devnet) |

Why the council held in meeting #2, from its facts table: moving back around the price would earn $0.136 of fees in
24 h but lose $0.154 to LVR (mainnet flow at the 0.04% pool), $0.030 worse than keeping the out-of-range position,
under a bar of $0.023. The rebalancing swap gained less than twice its cost, and the vault names no stake pool. With no
action chosen there was nothing over a tier, so meeting #2 raised no signature request; the owner's signing path was
first shown on a local validator (Status above), then on devnet with meeting #3.

Meeting #3 was forced with the rehearsal-only `SOL_AGENT_FORCE_ACTION=range_move` (sol/agent README), on a fresh agent
start, so it is the agent's meeting 1: the formula was skipped once and the move tagged "forced (rehearsal)" in the
API, the Memo and the Track record, and never scored. Tier, limit, reference check and the owner's signature ran as
usual. Moving back into the price cost the vault $0.089 (from $11.816 to $11.727), counted as LVR on the Track
record.
<!-- Source: qa-evidence DES-974/rehearsal (meeting1.json, meeting2.json facts F11–F31, step logs), 2026-12-08T14:23–14:26Z;
     forced/ (meeting, signature request and answer, record), 2026-12-08T15:43–15:44Z. -->

## Run it locally

Needs Node 24 and pnpm 10. Nothing below sends a devnet transaction; CoinGecko works without a key.

```sh
pnpm install
pnpm -C sol/data score     # one live scoring run on 30 days of mainnet data (keyless CoinGecko)
pnpm -C sol/data safety    # live token safety: the vault's tokens pass, USDT and a USDC look-alike block

# The app: agent API on 127.0.0.1:3431, web on 127.0.0.1:3411, the bot reading our devnet pool in dry run
docker compose -f sol/deploy/compose.yaml up -d --build
open http://127.0.0.1:3411
```

Without Docker: `pnpm -C sol/agent dev` and `pnpm -C sol/web dev` in two terminals (set `SOL_AGENT_DATA=coingecko` for
live CoinGecko data; the default there is demo data). Either way the council is scripted unless `SOL_AGENT_MODEL=claude`
and `ANTHROPIC_API_KEY` are set.

The program and the pool on a local validator (Orca Whirlpool and SPL Stake Pool cloned from devnet; needs the Solana
CLI and Anchor for the program):

```sh
pnpm -C sol/program test                          # client tests, cargo tests, anchor test on a local validator
pnpm -C sol/devnet validator -- --reset           # terminal 1
node sol/devnet/src/setup.ts --cluster localnet   # our pool at the CoinGecko price
node sol/devnet/src/bot.ts --cluster localnet --minutes 10 --http 8941
pnpm -C sol/agent test:validator                  # two meetings, a tier up and down, each Memo read back
```

Unit tests, offline (sol/data and sol/agent on recorded CoinGecko answers): `pnpm -r --filter "./sol/*" test`. With the
Solana CLI and Anchor installed, sol/program's tests also start a local validator.

## Known limits

- **Moving the range rarely pays at Orca's main pool fee.** Scores price the mainnet flow at that pool's 0.04% fee, and
  a move pays our pool's 0.20% swap fee. On the 30 days scored on 2026-12-08 every move scored below holding, so the
  scorer (`pnpm -C sol/data score`) picked Hold. That is the formula working, not a bug: a move has to pay.
  <!-- Source: qa-evidence DES-964 01-score-table.txt (2026-12-08T11:19:52Z): Hold −1.77, best move −2.42, pick hold. -->
- **JitoSOL yields about 3.7–3.8% a year**, measured from CoinGecko's 30-day JitoSOL/SOL ratio, so with a 0.1% instant
  unstake cost staking idle SOL breaks even only after about 10 days idle.
  <!-- Source: DES-964 01-score-table.txt "APY 3.78% … break-even 9.8 days"; DES-965 05-live-meeting.json 3.80%. -->
- **Funding's 7-day average is still being collected.** CoinGecko keeps no funding or open-interest history, so the
  "funding × its 7-day average" and "open interest +x% in 1 h" signals stay empty (and never wake the council) until
  our own samples cover the window.
- **Our devnet pool charges 0.20%.** Orca's devnet config has no 0.30% tier, so the pool uses the 0.20% tier at tick
  spacing 64. Its volume is never scored; its depth is whatever we seeded.
- **The hedge is paper.** No perp order is placed anywhere; its value is calculated from the price path and funding.
- **The council's history is one file the agent keeps.** Vaults, holdings and tiers are read from the chain; meetings,
  signature requests and scored results are in `state.json` (`SOL_AGENT_STATE_DIR`). On start each record is checked
  against the hash in its devnet Memo, and a file that does not match is set aside and the agent starts empty.
- **The reference price is off-chain** (CoinGecko, passed by the executor). The program checks its age and its distance
  from the pool price, but trusts it the way it trusts the agent key; an on-chain oracle would remove that trust.

Demo video script and the submission text: [`docs/demo-script.md`](docs/demo-script.md),
[`docs/submission.md`](docs/submission.md).

## Packages

| Folder | Package | What it is |
|---|---|---|
| `sol/program` | `@familiar/sol-program` | Anchor vault program (vault PDA, per-job tier limits, owner-only withdrawals, Orca Whirlpool and SPL Stake Pool CPI) |
| `sol/data` | `@familiar/sol-data` | CoinGecko data layer and scoring: pool trades, OHLCV, derivatives, token info, 30-day range backtest on mainnet pool candles, markout LVR on trades, paper hedge, token safety check (mint and freeze authorities read on chain), outside signals that wake the council (open interest, funding, volatility) |
| `sol/devnet` | `@familiar/sol-devnet` | Devnet setup: test USDC, our Orca Whirlpool pool, price-follow bot, test stake pool |
| `sol/agent` | `@familiar/sol-agent` | The council: meetings, per-job tiers, executor, Memo log, HTTP API for the web app |
| `sol/web` | `@familiar/sol-web` | Next.js app with Phantom |

## Deploy

The four services run as their own Docker compose project, `familiar-sol` ([`deploy/compose.yaml`](deploy/compose.yaml)),
on the same GCP VM (e2-medium, 4 GB) as the Ethereum app, serving <https://sol.familiar.despell.io> ([`../deploy/compose.yaml`](../deploy/compose.yaml), project
`familiar`). Names and ports do not overlap, and deploying either project never touches the other's containers.

| Service | Image (Dockerfile) | Port | Memory limit | Health |
|---|---|---|---|---|
| `sol-agent` | `familiar-sol-agent` ([`agent/Dockerfile`](agent/Dockerfile)) | 3431 | 384 MB | `GET /health` |
| `sol-web` | `familiar-sol-web` ([`web/Dockerfile`](web/Dockerfile), Next.js standalone) | 3411 | 384 MB | `GET /` |
| `sol-bot` | `familiar-sol-bot` ([`devnet/Dockerfile`](devnet/Dockerfile)) | 3432 (inside the container) | 256 MB | `GET /health` (last tick fresh) |
| `sol-sampler` | `familiar-sol-agent` (the agent's image) | none | 128 MB | none (writes the derivatives samples every 5 minutes) |

Ethereum uses 3401 (web), 3402 (server) and 80/443 (Caddy). Measured locally the three sol services use about 220 MB
together at rest.

**How the web app reaches the agent.** The same way as the Ethereum app: the browser only calls the web app.
`/api/agent/...` ([`web/lib/agent-proxy.ts`](web/lib/agent-proxy.ts)) passes the agent's reads on to `SOL_AGENT_URL`
over the compose network (the vault's chat, `vaults/<vault>/chat[/<id>]`, is public), and its writes
(`POST vaults/<vault>/meetings`, `vaults/<vault>/goal`, `vaults/<vault>/ask`, `signatures/<id>`) with
`SOL_AGENT_ADMIN_TOKEN` added on the server, so the token never reaches the browser. A write first has to pass the
owner check ([`web/lib/owner-check.ts`](web/lib/owner-check.ts)): a Phantom signature over that one write, or for a
chat line (`ask`) the owner's chat session, one Phantom signature good for an hour on this site and vault (DES-1015;
the site must be one of `SOL_SITE_HOSTS`, never taken from the request's Host header, DES-1019;
401 without one so the page signs it, 403 when refused, 503 `owner_unavailable` when the agent could not say who owns
the vault). Without an owner check every write is refused with 501, whatever the env holds. A meeting may take minutes
with Claude, so the web waits up to 5 minutes for it. The agent is not exposed to the internet. In front, the Ethereum
Caddy serves the Solana site at
`SOL_SITE_ADDRESS` ([`../deploy/Caddyfile`](../deploy/Caddyfile)):
`/health` goes to the agent, everything else to the web app. [`deploy/compose.vm.yaml`](deploy/compose.vm.yaml) puts
`sol-web` and `sol-agent` on the Ethereum project's network so Caddy can reach them.

```sh
# Local (or the VM before DNS): agent on 127.0.0.1:3431, web on 127.0.0.1:3411, the bot in dry run
docker compose -f sol/deploy/compose.yaml up -d --build
# 3411 or 3431 taken by a dev server: SOL_WEB_HOST_PORT=3413 SOL_AGENT_HOST_PORT=3433 docker compose ...

# The VM, behind the Ethereum Caddy (the Ethereum app must be up: it owns the network)
docker compose -f sol/deploy/compose.yaml -f sol/deploy/compose.vm.yaml up -d --build
```

On the VM the repository is unpacked at `~/familiar/sol-src` (the Ethereum app's copy stays at `~/familiar/src`), so
the compose files' `../../../` is `~/familiar` from either. The `sol_signals` volume can be seeded with an earlier
samples file before the first start, so the signals do not wait for an hour (or a day) of new samples.

Building on the VM: `next build` for the web image needs about 1 GB on its own. Build one image at a time there
(`COMPOSE_PARALLEL_LIMIT=1`) so it does not squeeze the running Ethereum app.

**The bot.** Without a key it runs in dry run (`SOL_BOT_DRY_RUN=true` in
[`deploy/sol-settings.env`](deploy/sol-settings.env)): it reads our devnet pool and CoinGecko every 10 s and logs the
swap it would make, sending nothing. It swaps only when the VM's bot env file sets `SOL_BOT_DRY_RUN=false` and a key.
The tick log is on the `sol_bot_logs` volume. `/health` turns 503 when no tick has finished for three intervals or the
last six all failed; past twice that the bot exits and `restart: unless-stopped` starts it again (compose does not
restart a container only for being unhealthy).

**The agent's state is kept on the `sol_agent_state` volume** (`SOL_AGENT_STATE_DIR=/data/state`: meetings,
signature requests, tier history, scores). A redeploy or restart reads it back and checks it against the Memo hashes
(log line `state: … meeting(s) read back, Memo hashes checked`); without `SOL_AGENT_STATE_DIR` it is memory only.

### Environment

Non-secret settings are committed in [`deploy/sol-settings.env`](deploy/sol-settings.env); compose loads it first,
then the VM's secret files, which win. One exception: `SOL_SITE_HOSTS` is pinned in
[`deploy/compose.vm.yaml`](deploy/compose.vm.yaml) (a compose `environment` value beats every env file), so a VM file
cannot widen the sites a chat session counts for; change it there, with `SOL_SITE_ADDRESS`, when the domain moves.
Names only below; values never go in the repository.

| Name | Service | What it is | Default |
|---|---|---|---|
| `SOL_AGENT_DATA` | agent | `coingecko` (sol/data) or `demo` | `coingecko` (settings file) |
| `SOL_AGENT_MODEL` | agent | `claude` or `scripted` (no model calls) | `scripted` (settings file) |
| `SOL_AGENT_CLUSTER` | agent | `devnet` (never mainnet) | `devnet` |
| `SOL_AGENT_ADMIN_TOKEN` | agent, web | Turns the agent's writes on; the web adds it to its two writes | unset = read-only |
| `ANTHROPIC_API_KEY` | agent | For `SOL_AGENT_MODEL=claude` | unset |
| `SOL_AGENT_PRIVATE_KEY` | agent | Agent fee payer for the Memo log (base58, 64 bytes) | unset = Memo log off-chain |
| `SOL_AGENT_RPC_URL` | agent | Devnet RPC for the Memo log (on-chain only with an RPC and `SOL_AGENT_PRIVATE_KEY`); HTTP only, confirmations are polled | `SOLANA_DEVNET_RPC_URL` |
| `SOL_AGENT_STATE_DIR` | agent | Folder for `state.json` (meetings, signature requests, scores, Memo log) kept across restarts | memory only; compose: `/data/state` |
| `SOL_AGENT_MEETING_EVERY_MINUTES` | agent | Every vault meets at least this often, signal or not; 0 = off | `60` |
| `COINGECKO_API_KEY`, `COINGECKO_PLAN` | agent, bot | CoinGecko key and plan (`demo` for a Demo key; a key without a plan is taken as paid) | unset = keyless public API |
| `SOL_AGENT_URL` | web | Where `/api/agent` sends requests | `http://sol-agent:3431` (compose) |
| `SOL_SITE_HOSTS` | web | The hosts the site is served at, comma-separated; a chat session signed on any other site is refused. A host with a port matches only that port; without one, a local name (`localhost`, `127.0.0.1`, `*.localhost`) matches any port and any other host only the default one. Read when the proxy route loads (once per server in production, on the first `/api/agent` request), which warns about entries it leaves out | unset = `sol.familiar.despell.io`, `sol.localhost`, `localhost`, `127.0.0.1`; [`deploy/compose.vm.yaml`](deploy/compose.vm.yaml): `sol.familiar.despell.io` only |
| `NEXT_PUBLIC_SOLANA_RPC` | web | Browser RPC. Read at build time (Next inlines it), so set it when building | public devnet |
| `SOL_BOT_DRY_RUN` | bot | `true` reads only; `false` swaps | `true` (settings file) |
| `SOLANA_PRIVATE_KEY` | bot | Bot key (base58, 64 bytes); the pool authority in `devnet/deployments/devnet.json` | unset (dry run needs none) |
| `SOLANA_DEVNET_RPC_URL`, `SOLANA_DEVNET_WS_URL` | bot, agent (RPC only) | Devnet RPC and websocket. Keep the websocket on the public devnet: a provider's websocket that sends binary frames crashes the client's confirmations | `https://api.devnet.solana.com`, `wss://api.devnet.solana.com` (settings file) |
| `SOL_SIGNALS_SAMPLES` | agent, sampler | The derivatives samples file | `/data/signals/derivatives-samples.jsonl` on the `sol_signals` volume (settings file) |
| `SOL_SITE_ADDRESS` | Ethereum Caddy | The Solana site's domain, in `~/familiar/site.env` | unset = `http://sol.localhost` only |

### What a person puts on the VM

| Where | What | When |
|---|---|---|
| DNS (Cloudflare) | An A record for the Solana site (for example `sol.familiar.despell.io`) to the VM's IP | Before HTTPS |
| `~/familiar/site.env` | `SOL_SITE_ADDRESS=<that domain>`, then recreate the Ethereum Caddy so it reads it (`docker compose -f deploy/compose.yaml up -d caddy`). A different domain than `sol.familiar.despell.io` also goes in `SOL_SITE_HOSTS` in [`deploy/compose.vm.yaml`](deploy/compose.vm.yaml), or every chat line is refused | After DNS |
| `~/familiar/sol-agent.env` (chmod 600) | `SOL_AGENT_ADMIN_TOKEN`, and when wanted `ANTHROPIC_API_KEY` with `SOL_AGENT_MODEL=claude`, `SOL_AGENT_PRIVATE_KEY`, `COINGECKO_API_KEY`/`COINGECKO_PLAN` | Before the first deploy (all optional; without them the agent is read-only, scripted, Memo off-chain, keyless) |
| `~/familiar/sol-web.env` (chmod 600) | `SOL_AGENT_ADMIN_TOKEN` (the same value as the agent's), for the web's writes. They also need the owner check (DES-972); without it they stay refused | With DES-972 |
| `~/familiar/sol-bot.env` (chmod 600) | `SOLANA_PRIVATE_KEY` (the pool authority) and `SOL_BOT_DRY_RUN=false` | When the bot may swap on devnet (it spends devnet SOL) |
