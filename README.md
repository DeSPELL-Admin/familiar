# Familiar

**Familiar is an agent that tends your liquidity position within limits you set. As its results build up, it is
trusted with more, and you can set that back at any time.**

A council of three agents (Lumen, Nyx and Kit) manages a Uniswap v4 concentrated-liquidity vault on Unichain Sepolia and
Hedera Testnet. The share of the vault they may move alone is their **Tier**: it rises after a record of beating "do
nothing", drops at once after a bad move, and a Uniswap v4 hook enforces it on-chain. Anything above the limit runs only
with the owner's signature. Every decision, with the numbers it rests on, is written to Hedera Consensus Service.

Built for ETHGlobal Agentic Markets, Building from Scratch track. Prizes entered: Hedera "Smartest DeFi Agent", Uniswap
"Build with Uniswap".

| What | Where |
|---|---|
| Demo video | TBD after recording |
| Live app | [familiar.despell.io](https://familiar.despell.io) (testnets only; connect MetaMask to make a vault) |
| Live demo vaults, read only, no wallet | [Hedera Testnet](https://familiar.despell.io/vault/hedera-testnet/0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC) · [Unichain Sepolia](https://familiar.despell.io/vault/unichain-sepolia/0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E) |
| Decision log (HCS topic, Hedera Testnet) | [0.0.11718992 on HashScan](https://hashscan.io/testnet/topic/0.0.11718992) |
| Contracts | [Deployments](#deployments) |
| Uniswap feedback | [FEEDBACK.md](FEEDBACK.md) |
| Plan, decisions, prompts | [docs/](docs/) |

## Contents

- [The problem](#the-problem)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [How the agents decide](#how-the-agents-decide)
- [Where Uniswap v4 is used (code lines)](#where-uniswap-v4-is-used)
- [Where Hedera is used](#where-hedera-is-used)
- [Where pool prices come from: replayed trades](#where-pool-prices-come-from-replayed-trades)
- [Keys: where they live](#keys-where-they-live)
- [Known limits](#known-limits)
- [Next steps](#next-steps)
- [How AI was used](#how-ai-was-used)
- [Run it](#run-it)

## The problem

On Uniswap v3/v4 you earn fees only while the price is inside the range you chose. When it leaves, fees stop and you
hold one token. Someone has to decide whether to move the range, widen it, pull out or wait — and every move costs swap
fees and locks in losses. People cannot watch all day; rule-based vaults ("always re-center") pay costs on every wiggle;
handing keys to an AI bot gives no idea what it did or why, and one large mistake can lose everything.

Familiar lets agents do the watching and judging, and keeps the risk bounded: autonomy is earned by results, the limit
is enforced by the chain, and every reason is public.

## How it works

1. **Create a vault.** In the chat, pick a pool, then a range width on a card (default ±5%), deposit test tokens, and
   pick a preset: the highest Tier the record can reach ("Ask me every time", "Small moves", "Medium moves" (default),
   "Big moves"). One MetaMask account signs; the same address works on both chains. A per-user agent
   wallet is created and becomes the vault's agent. The vault starts at **Tier 0**: every move needs your signature.
2. **The agents wake** only when a numeric check says so: price near the range edge, out of range, volume or
   volatility at 2× normal, or a chat message asking them to act ("move now"). A new vault also meets once at its first
   check, so the chat has a meeting to answer from. Otherwise a vault in range with no signal holds by rule, with no LLM
   call and nothing on HCS. Automatic meetings are at least 30 minutes apart per vault, counting the
   meetings your chat opens; a chat message asking them to act meets at once, and a question gets Kit's answer without
   a meeting. After a restart the server reads each vault's last meeting back from HCS, so the gap holds across
   deploys.
3. **They meet.** Lumen proposes ranges from tool numbers, Nyx checks them against limits, the reference price and an
   `eth_call` of the exact transaction, Kit picks one. Every number comes from a tool.
4. **Inside the Tier limit,** Kit hands the move to the executor, the agent wallet sends it, and FamiliarHook re-checks
   the limit inside the pool. **Outside it,** a signature card appears; the move runs only after you sign it (EIP-712)
   in MetaMask.
5. **Every meeting is logged** to one HCS topic. A move goes in full: the snapshot hash, the three agents'
   statements, every tool call, the decision and what happened. A hold goes as a one-message summary: the snapshot
   hash, wake, Tier, range, Nyx's verdict, the checks that blocked a move and Kit's reason. The meeting screen shows
   such a hold as a short "Range held" row when the server no longer keeps its full record.
6. **The scorer** compares each executed move with "had we held" over the prices that actually passed. 4 of the last
   5 scored moves since the last Tier change better than holding → one Tier up (never above the preset's ceiling). Any move more than 1% worse → one Tier
   down at once. Each score also goes to the agent wallet's ERC-8004 reputation.
7. **You stay in charge.** Lowering the Tier takes one chat line and applies at once. Raising takes your signature.
   The agents can never raise their own Tier.

| Tier | Share the agents may move alone | Range shift per move | Cooldown |
|---|---|---|---|
| 0 | 0% (every move needs a signature) | — | — |
| 1 | 10% | ±1× range width | 30 min |
| 2 | 25% | ±2× range width | 15 min |
| 3 | 50% | ±4× range width | 5 min |

Up slowly, down at once. Defaults are deliberately small so the demo shows Tiers moving. Full plan:
[docs/plan.md](docs/plan.md).

### Screens

| Create a vault | Agent meeting | Signature card | Ledger |
|---|---|---|---|
| TBD after deploy | TBD after deploy | TBD after deploy | TBD after deploy |

## Architecture

```mermaid
flowchart TB
  U["Owner · MetaMask"]
  W["Web app · Next.js"]
  L[("Claude API")]
  subgraph Server["Server · one always-on Node program"]
    direction TB
    C["Collector<br/>Swap logs → snapshot + hash"]
    K["Wake check + queue<br/>plain numbers, no LLM"]
    A["Agent council<br/>Lumen · Nyx · Kit"]
    E["Executor<br/>per-user agent wallets"]
    S["Scorer<br/>move vs. hold → Tier"]
    R["Price replayer<br/>demo only"]
  end
  subgraph Chain["Each chain · Unichain Sepolia and Hedera Testnet · same contracts"]
    V["FamiliarVault"]
    PM["Uniswap v4 PoolManager"]
    H["FamiliarHook<br/>re-checks the Tier limit"]
    I["ERC-8004 identity + reputation"]
  end
  subgraph Hed["Hedera only"]
    T[("HCS topic<br/>decisions + Tier changes")]
    P["Chainlink HBAR/USD"]
  end
  U <--> W
  W -- "chat · signatures" --> A
  U -- "deposit · withdraw · signed moves" --> V
  PM -- "Swap events" --> C --> K --> A
  A <-- "reads · objects · chooses" --> L
  A -- "in-limit move or signature request" --> E
  E -- "rebalance" --> V
  V -- "unlock · modifyLiquidity · swap" --> PM
  PM -- "beforeAdd/RemoveLiquidity" --> H
  A -- "decision record" --> T
  S -- "tier-change" --> T
  S -- "Tier by score" --> V
  S -- "reputation" --> I
  R -- "swaps toward the reference price" --> PM
  P -- "latestRoundData (read)" --> R
```

- The only always-running part is the deterministic pipeline from collector to queue. Only meetings call the LLM, and
  the LLM never sees a key.
- Money lives only in the on-chain vaults. The agent wallet can only ask its own user's vault to move the range; it
  cannot withdraw, send elsewhere or raise the Tier.
- The same contracts and deploy scripts run on both chains. Uniswap has no official v4 deployment on Hedera, so the
  scripts deploy the unmodified v4-core 1.0.2 PoolManager there.
- Each part's details: [server/README.md](server/README.md).

| Path | What lives there |
|---|---|
| [`contracts/`](contracts/) | Foundry: FamiliarVault, FamiliarHook, the shared limit-check library, factory, deploy scripts |
| [`server/`](server/) | Collector, wake check, agent council, executor, HCS log, scorer, price replayer; HTTP API |
| [`web/`](web/) | Next.js app: create a vault, chat with the council, signature cards, ledger |
| [`shared/`](shared/) | TypeScript types and constants used by server and web (`PoolSnapshot`, HCS entry, agent tools) |
| [`docs/`](docs/) | Plan, work breakdown, decision log, prompts |
| [`scripts/`](scripts/) | Repo tooling, e.g. `with-key.mjs` for testnet deploys |

## How the agents decide

Numbers are computed deterministically by a tool (`move_economics`); the agents interpret the scores, choose and
explain. It is the same frame the industry uses (Kamino's "fees − rebalance cost − impermanent loss", Charm, Gamma
and Steer's volatility-based ranges, Revert's exit threshold, Charm's TWAP deviation check).

```
① position value     V = L·(2√P − √Pa − P/√Pb)
② expected fees      volume × fee rate × (our L / active L) × in-range ratio × H
③ candidate ranges   width exactly as the user chose, only the center differs
                     (spot · TWAP · reference price) + "hold"
④ expected LVR       (σ²/4) · L√P × in-range ratio × H      (full range: V·σ²/8)
⑤ time to exit       E[τ] ≈ w²/σ²  (w = log half-width) → expected move frequency
score = ② − ④ − move cost (gas + fee and slippage of the rebalancing swap)
move:  (best score − hold score) > threshold   and   the contract's cooldown has passed
```

- Defaults (tunable): σ = realized volatility of hourly log returns over the price history, H = 24 pool hours,
  threshold = max(2 × move cost, 0.1% of V). There is no separate cooldown in the agents; they use the contract's
  per-Tier value.
- The range width is fixed to the user's choice for the hackathon. Applying the user's advanced settings when the
  agents judge it safe (dec-2026-12-03-021) is a [next step](#next-steps).
- Time is pool time. The Unichain replay plays 1 minute every 2 seconds, so 24 pool hours are 48 real minutes.
- The in-range ratio comes from `backtest_range`; with too little history, ⑤'s approximation is used.
- An out-of-range position earns no fees and has no LVR, and holds one token. So "out of range" is not a reason to move;
  the score decides.
- Nyx checks the cooldown and the threshold. Kit follows the score when the gap is large and uses context (the owner's
  request, recent chat) only when candidates are close.
- Sources: the LVR formula is from [Milionis et al.](https://arxiv.org/pdf/2208.06046), the width and volatility
  trade-off from [Cartea et al.](https://arxiv.org/html/2309.08431). ⑤ is a driftless Brownian motion approximation.

Code: [`server/src/agents/math.ts`](server/src/agents/math.ts) (the formula), [`tools.ts`](server/src/agents/tools.ts)
(the 16 tools), [`council.ts`](server/src/agents/council.ts) (the meeting).

**Nyx's gates.** A failed gate either forces "hold" or sends the move to the owner's signature:

| Gate | Fails when | Effect |
|---|---|---|
| reference deviation | pool price more than 2% from the reference price (possible manipulation) | hold |
| reference missing | no reference, wrong source for the chain, or a Chainlink price older than 90 000 s | signature |
| cooldown | the vault moved within its Tier's cooldown | hold |
| economics | gain over hold ≤ threshold | hold (that candidate) |
| limits | the move breaks the Tier's width, shift or share limit | signature |
| simulation | the exact move reverts in `eth_call`; the decoded revert is shown on the signature card | signature |

**Who holds which tool.** Lumen reads (`pool_state`, `price_history`, `market_stats`, `backtest_range`,
`move_economics`). Nyx reads and simulates (`reference_price`, `track_record`, `check_limits`, `quote_slippage`,
`preview_move`, `simulate_move`). Only Kit acts (`execute_move`, `request_signature`, `log_decision`, `lower_tier`,
`reply`). The model's sentences cite numbers as `{F3}` placeholders filled from tool results; a sentence with a raw
number is rejected, retried once, then replaced by a sentence written in code. Kit's output schema only offers the
allowed candidates within one threshold of the best score; it adds hold when nothing cleared the threshold, or when Nyx
objects and the best gain is at most twice the threshold.

**Models.** Lumen and Nyx run on Claude Haiku, Kit on Claude Opus (Anthropic API,
[`model.ts`](server/src/agents/model.ts)). If the model is unavailable, the formula decides.

## Where Uniswap v4 is used

The limit check lives in one library that both the vault and the hook run, so the rule is the same whether the move
goes through our hook pool or (later) a hookless pool.

| What | Code |
|---|---|
| Hook permissions: `beforeInitialize`, `beforeAddLiquidity`, `beforeRemoveLiquidity` | [`FamiliarHook.sol#L16-L18`](contracts/src/FamiliarHook.sol#L16-L18), [`#L62-L79`](contracts/src/FamiliarHook.sol#L62-L79) |
| Fixed-fee pools only (dynamic fee refused at initialize) | [`FamiliarHook.sol#L86-L89`](contracts/src/FamiliarHook.sol#L86-L89) |
| First leg of an agent move: no move at Tier 0 or in cooldown | [`FamiliarHook.sol#L91-L107`](contracts/src/FamiliarHook.sol#L91-L107) |
| Last leg: the full Tier check against the hook's own record of the vault's range and last move | [`FamiliarHook.sol#L109-L145`](contracts/src/FamiliarHook.sol#L109-L145) |
| The shared limit check (Tier share, range shift, width, cooldown) | [`FamiliarLimits.sol#L81-L133`](contracts/src/libraries/FamiliarLimits.sol#L81-L133) |
| Vault → PoolManager: `unlock`, `modifyLiquidity`, `swap`, settle | [`V4PoolAdapter.sol#L140-L198`](contracts/src/adapters/V4PoolAdapter.sol#L140-L198) |
| Agent move, owner move, owner-signed move (EIP-712) | [`FamiliarVault.sol#L189-L212`](contracts/src/FamiliarVault.sol#L189-L212) |
| The vault applies the same check after the pool call (guard on hookless pools) | [`FamiliarVault.sol#L325-L342`](contracts/src/FamiliarVault.sol#L325-L342) |
| The factory deploys its own hook with CREATE2 and accepts only its own hook, or no hook | [`FamiliarVaultFactory.sol#L65-L105`](contracts/src/FamiliarVaultFactory.sol#L65-L105) |
| Hook address mining with `HookMiner` (deployer = factory) | [`PoolSteps.sol#L194-L209`](contracts/script/base/PoolSteps.sol#L194-L209) |
| Pool state from PoolManager `extsload` (no StateView needed) | [`server/src/replayer/driver.ts#L163-L177`](server/src/replayer/driver.ts#L163-L177) |
| `Swap` events → pool snapshots | [`server/src/collector/logs.ts`](server/src/collector/logs.ts) |
| Uncollected fees from PoolManager storage (as v4's StateLibrary) for scoring | [`server/src/scorer/fees.ts`](server/src/scorer/fees.ts) |

The hook has no admin functions: nobody, us included, can change the fee, the limits or the cooldowns after deployment.
What we ran into building on v4: [FEEDBACK.md](FEEDBACK.md).

## Where Hedera is used

- **The AI acts on Hedera.** The agent wallet moves the range of a vault in our v4 pool on Hedera Testnet (EVM). Example
  transactions: [`0x212a…f1b8`](https://hashscan.io/testnet/transaction/0x212aee1eaa9b1bdbce115c9a3c6dd408d985fe4956c9fedbb9de34186b59f1b8),
  scored +0.68% against holding, mostly on fees from the team's demo swaps, and
  [`0x6ba5…dded`](https://hashscan.io/testnet/transaction/0x6ba599875aa250ff13f7f9260bca8207c89a534dc4dd4cb2e62e7faba103dded)
  (both with a [demo flow](#part-of-the-hedera-testnet-pools-trading-is-a-demo-flow)).
- **HCS decision log.** Every meeting and every Tier change (from, to, by scorer or owner, the meetings it rests on)
  goes to one topic for both chains. A move's full record (snapshot hash, statements, tool calls, decision, outcome) is
  about 32 KB of JSON; it goes out behind a readable header line, brotli-compressed, in 5 to 7 chunks (one transaction
  per 1 KB chunk) with the Hedera SDK. A hold is a one-message summary. Both are read back from the Mirror Node. Anyone can recompute the scores that moved a Tier. Topic:
  [0.0.11718992](https://hashscan.io/testnet/topic/0.0.11718992). Code: [`server/src/hcs/`](server/src/hcs/).
- **Real-time data.** The Hedera pool follows the live Chainlink HBAR/USD feed on Hedera; Nyx refuses to act alone on
  a price older than the feed's 24-hour heartbeat plus an hour.
- **Spending limits and human approval.** The Tier ladder, presets, and the hook; over-limit moves need the owner's
  signature.
- **Several agents.** Lumen proposes, Nyx pushes back, Kit decides.
- **ERC-8004.** One identity per user's agent wallet, on both chains (Hedera uses the official v2.0.0 registries at
  `0x8004A818…BD9e` and `0x8004B663…8713`). The scorer writes one reputation entry per agent per scored move
  (`tag1` = Lumen, Nyx or Kit; `tag2` = vault; `feedbackURI` = the HCS record).
- MetaMask only: an ECDSA account uses the same 0x address on Hedera, so no HashPack is needed.

## Where pool prices come from: replayed trades

Testnet pools have no outside traders, so nothing would move their price. A **price replayer** in the server trades in
our own pools (the replayer code never calls a vault) to steer each pool towards a reference price
(decision dec-2026-12-03-020; on Hedera, Chainlink replaced Pyth after Pyth dropped Hedera, DES-821):

| Pool | Reference price | How |
|---|---|---|
| Unichain Sepolia | **Replay of Unichain mainnet history**: the Uniswap v4 ETH/USDC 0.05% pool, one close per minute over 14 days, recorded from its `Swap` events ([`server/data/unichain-eth-usdc-1m.csv`](server/data/unichain-eth-usdc-1m.csv)) | The first 7 days are look-back for the agents; the last 7 days replay at demo speed, 1 minute every 2 seconds (30×; the week takes 5.6 hours), then loop |
| Hedera Testnet | **Live Chainlink HBAR/USD** on Hedera ([`0x59bC…b4a`](https://hashscan.io/testnet/contract/0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a)) | Each step the replayer reads `latestRoundData`; when the pool is more than 2% off that price it swaps back to it (`HEDERA_REPLAY_DEADBAND`), so smaller feed moves cost no testnet swap. The feed updates itself on a 0.5% move or every 24 hours. A price older than 90 000 s (the heartbeat plus an hour), or a feed that cannot be read, pauses swapping with the reason in the log until a usable price arrives |

The replayer wallet also supplies wide background liquidity to both pools so its swaps have depth to trade against. The
position is held by the v4-core test router (test tokens; vault positions are separate) and the replayer refills it if
it is removed, within limits (see [server/README.md](server/README.md#price-replayer-srcreplayer)).

**Trading volume in our pools is replayer trades, plus two demo flows on Hedera (below)**, so every fee a vault earns
comes from these trades, and agent scores are results on replayed prices, not real-market returns. The 30× replay speed
is the market's clock, not video speed-up.

### Part of the Hedera testnet pool's trading is a demo flow

The Hedera pool is thin, and the replayer only trades the gap to Chainlink when it passes 2%, so the pool sees little
volume. Just before the flow below, the council's 24-hour volume figure for the pool was about $56 an hour, and most of
it was one catch-up swap of $1,127 at 05:11 UTC. That is too little for any range move to pay for itself.

To show an agent move on Hedera, the team first ran these steps on 2026-12-04 between 08:40 and 08:49 UTC. All of
them came from one team wallet,
[`0xAA1A…07ee`](https://hashscan.io/testnet/account/0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee). On Hedera testnet
that wallet is also the replayer, the demo vault's owner, the scorer that writes Tier values and ERC-8004 results, and
the HCS writer's account.

1. **As the owner:** moved the demo vault's range to just outside the price and widened it from 210 to 1,000 ticks
   (only the owner can change the width; the agents keep it). Then deposited 1,000 tUSD and set Tier 3. The vault had
   already been out of range since its 02:54 UTC move (the price sat just below the range until a swap at 05:11
   carried it above).
2. **A scripted flow:** ten rounds. Each round sold tHBAR to push HBAR about 10.7% below Chainlink (12% in the pool's
   tHBAR-per-tUSD price), then at once swapped back to the Chainlink price. Twice, the replayer's own step got there
   first. That made 20 swaps and about $24,300 of volume in seven minutes, for about 4.3 HBAR of gas, plus 0.1 HBAR
   for one swap back that reverted. The vault's range was outside these prices, so the vault earned none of their
   fees.
3. **As the owner, in the chat:** "Move now."

The council's fee estimate averages the last 24 hours of volume. The flow raised that average from about $56 to
$1,072 an hour. The script swapped back at once so that no pushed price landed in the hourly closing prices the council
reads: the volume figure behind the fee estimate rose about 20 times, while the volatility figure (about 1.2% an hour)
did not change. At that volume, with the owner's wider range and larger deposit, moving to a range around the price
cleared the threshold: +$11.81 over holding, against a threshold of $1.98. Lumen noted the 100× volume as possibly
noisy, and Nyx's verdict was to oppose; Kit moved anyway, as the owner had asked. The agent's move stayed within
Tier 3's limits ([`0x6ba5…dded`](https://hashscan.io/testnet/transaction/0x6ba599875aa250ff13f7f9260bca8207c89a534dc4dd4cb2e62e7faba103dded);
council record [HCS #232–237](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/232)).

The fees the council expected did not come. After the flow stopped, the pool stayed within 2% of Chainlink, so the
replayer made no trades and the vault earned no fees. The scorer scored the move 30 minutes later: −0.001% against
holding ($1,980.73 moved vs $1,980.75 held). The price stayed in the new range the whole time; Lumen had forecast 74%.
The Tier stayed at 3. The vault's agent wallet has one ERC-8004 identity (#227), and the scorer wrote one result each
for Kit, Lumen and Nyx under it (see [Deployments](#deployments)).

**A second run, with the flow inside the range.** The first run showed a move but no fees: once the flow stopped,
nothing traded. So the team ran it again the same day between 14:25 and 14:36 UTC. The team's steps came from the same
wallet; the move itself was sent by the vault's agent wallet:

1. **As the owner:** moved the range back to just outside the price, still 1,000 ticks wide
   ([`0x33e8…205a`](https://hashscan.io/testnet/transaction/0x33e880543bdf165563d0917b56b384902b849df51dc8b0c38e1ed3580aee205a)).
   The deposit and Tier 3 stayed.
2. **As the owner, in the chat:** "Move now." at 14:30 UTC. The 24-hour volume figure still held the first flow, so a
   move around the price cleared the threshold again: +$10.87 over holding, against $1.98. Lumen forecast the price in
   the new range 72% of the time, Nyx opposed, and Kit moved
   ([`0x212a…f1b8`](https://hashscan.io/testnet/transaction/0x212aee1eaa9b1bdbce115c9a3c6dd408d985fe4956c9fedbb9de34186b59f1b8);
   council record [HCS #238–244](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/238)).
3. **A scripted flow inside the new range:** ten rounds between 14:31 and 14:36 UTC. The pool started about 1.3% above
   Chainlink (inside the replayer's 2% band). Each round sold tHBAR to push HBAR 0.2% below Chainlink, a move of about
   1.5% that kept the price inside the vault's new range, then swapped back to where it started. That made 20 swaps
   and about $9,350 of volume, for about 4.2 HBAR of gas. This time the vault's liquidity was in range, so it earned
   its share of these swaps' fees: about $18 by the end of the flow.

The scorer scored the move at 15:01 UTC: +0.68% against holding ($1,970.32 moved vs $1,956.88 held). The moved range
earned $19.52 of fees, most of them from the demo swaps. Without any of its fees the move would have been $6.07 behind
holding; without the demo swaps' fees alone, about $4.6 behind (the rest came from one replayer swap at 14:47 UTC). So
this score shows the scoring at work on a flow the team made, not a market result. The price stayed in the new range
the whole time (Lumen had forecast 72%), and the Tier stayed at 3, the owner's ceiling. The scorer wrote one ERC-8004
result each for Kit, Lumen and Nyx under #227 (see [Deployments](#deployments)).

## Keys: where they live

Only testnets and test funds are used. No key is in this repository; [`.env.example`](.env.example) lists names only.
Server values sit in the server's environment (a gitignored env file locally, the VM's environment in deployment).

| Key | Environment variable | Held by | Can | Cannot |
|---|---|---|---|---|
| Owner wallet | — | The owner, in MetaMask | Deposit, withdraw, sign over-limit moves, raise the Tier | — |
| Agent wallets | `AGENT_WALLET_MNEMONIC` (one seed; each owner's wallet derived from it) | The executor only | Ask its own user's vault to move the range (within limits, or with the owner's signature). Holds gas only | Withdraw, send elsewhere, touch other vaults, raise the Tier |
| Scorer | `SCORER_PRIVATE_KEY` | The scorer | Write Tier values by score, lower the Tier for the owner, write ERC-8004 reputation | Move positions, raise above the owner's ceiling |
| Replayer | `REPLAYER_PRIVATE_KEY` | The price replayer (demo only) | Swap in our pools, add background liquidity | Touch vaults |
| HCS writer | `HEDERA_OPERATOR_KEY` | The HCS log | Submit to our topic (its submit key; the topic has no admin key) | — |
| Deployer | not in the server; injected per command by [`scripts/with-key.mjs`](scripts/with-key.mjs) as `DEPLOYER_PRIVATE_KEY` | A team member's machine | Testnet deploys | — |
| LLM | `ANTHROPIC_API_KEY` | The council | Call Claude | See any wallet key |

On the testnets the server roles share keys. On Hedera one team wallet
([`0xAA1A…07ee`](https://hashscan.io/testnet/account/0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee)) is the replayer,
the scorer, the HCS writer's account and the demo vault's owner; the agent wallets are separate. A product would give
each role its own key.

The model never sees a key. If an agent wallet key leaked, the attacker could only move ranges within the limits of that
user's vault. The hackathon derives every agent wallet from one seed in the server's environment; a product would move
them to a KMS or a TEE-based wallet provider.

## Known limits

- **Replayed trades.** Pool prices are driven by our replayer; scores and fees are results on replayed trades, not
  real-market returns.
- **The Hedera agent moves were set up.** Their volume came from scripted demo flows run by the team, not from traders,
  and so did most of the fees behind the second move's +0.68% score
  ([details](#part-of-the-hedera-testnet-pools-trading-is-a-demo-flow)).
- **Early Hedera council records show prices upside down.** Records written before the fix was deployed on 2026-12-04
  (the last one at 08:32 UTC) give Hedera prices as tHBAR per tUSD (about 20) instead of USD per HBAR (about 0.049).
  HCS messages cannot be edited, so the topic and the council screen still show them as written.
- **One Hedera council record contradicts itself on Nyx.** In the record of the 2026-12-04 08:49 UTC agent
  move ([HCS #232–237](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/232)), Nyx's verdict is
  "oppose" but its statement reads "All checks passed; I have no objection." Nyx had read the owner's message, so the
  public copy replaced its words with a statement written in code, and that statement looked only at the checks.
  Nyx's code-written public statement now says only its verdict; the record itself cannot be edited.
- **Hook pools split liquidity.** A v4 hook is fixed at pool creation, so on-chain enforcement means our own pool. In
  a real market it would compete with the deep existing pool for the same pair and get almost no trades. The product
  direction is depositing into existing pools with the vault enforcing limits ([next steps](#next-steps)).
- **One scorer key** writes Tier values and ERC-8004 results on both chains.
- **Who is asking is not checked** on the signature routes: anyone who can reach the server can list a vault's
  pending signature requests (`GET /signatures?chain&vault`) and act on them. Signing an over-limit move still needs
  the owner's key. The chat takes the owner's session (one signature per vault, 24 hours).
- **Memory only.** Chat turns, signature requests and execution records live in memory; a restart clears them (the vault
  keeps its Tier, nonce and cooldown on-chain). The scorer's ledger is rebuilt from what is public: decisions and tier
  changes from the HCS topic, agent results from its ERC-8004 entries, moves from the vault's events, 5 days back. A
  score's USD breakdown is not public, so it is empty after a restart, and a move that came due while the server was
  down without its result on chain is shown as not scored rather than scored twice. The wake check's 30-minute gap is
  rebuilt from each vault's last meeting on the HCS topic.
- **In-limit moves have no human signature,** by design. Testnets and test funds only.
- **The scorer's fee model is an approximation** (volume in range × fee rate × our share of active liquidity).
- **Rounding at the exact Tier share.** The vault rounds against the swap, so a swap sized exactly at the Tier share can
  be refused; the agents trim it to what the vault's own numbers allow.
- **Slippage is estimated** from the pool on the live server; the V4Quoter port exists but is not connected.
- **Background liquidity** is held by the v4-core test router, so anyone could remove it; the replayer refills it a
  limited number of times, then pauses.
- **The agents keep no memory** between meetings. Per-agent scores go to ERC-8004 only and do not feed back into
  decisions.

## Next steps

- **Vaults on existing pools.** The vault already runs the same limit check as the hook through a pool-adapter slot
  (only the v4 adapter is built). Next: deposit into busy existing pools (v4 without our hook, v3-style pools), enforce
  limits in the vault, and let the agents allocate between pools under their own limit.
- **Decision memory.** Feed each agent's past results back into its meetings, so a record of being wrong changes how
  much weight its proposals get.
- **Advanced settings.** Let owners set preferences (width, wake distance, risk) that the agents consult and apply only
  when they judge it safe (dec-2026-12-03-021); owners without them keep the preset defaults.
- The owner's session on every route that acts for an owner (agent registration and the chat have it), persistent storage, separate
  scorer keys per chain, and KMS or TEE-based signing.

## How AI was used

ETHGlobal asks for clear attribution. In short: **people made the decisions, AI wrote the code.**

**Design and planning happened before the event; all code was written during it.** The repository's first commit is
2026-12-04 02:00 KST, the start of hacking. The planning document, work breakdown and HTML design mockups were made
before that. The mockups are not in this repository; the screens were rebuilt from scratch in Next.js
(dec-2026-12-03-023).

| Part | Who | Where |
|---|---|---|
| Product decisions: the idea, the name, Tier ladder and presets, prizes entered, reference prices, key handling, the LLM provider | The team (people). Each is quoted in the team's decision log | [docs/decisions.md](docs/decisions.md) |
| Planning document and work breakdown (Korean original, before the event) | Drafted with an AI assistant in planning sessions; the team chose every direction in it | [docs/plan.md](docs/plan.md), [docs/issues.md](docs/issues.md) |
| Issues and task briefs | Written by people and an orchestrating AI agent from the plan | [docs/prompts/](docs/prompts/) |
| All code: `contracts/`, `server/`, `web/`, `shared/`, `scripts/`, CI | Written by AI coding agents (Claude Code), one issue per agent, during the event. Reviewed by a second model (OpenAI Codex, Google Gemini or another Claude model) before each pull request; merges approved by a person | Each pull request names its issue (`DES-8xx`); see `git log` |
| Research: v4 deployment addresses, whether v4 runs on Hedera, Pyth and price-history sources, ERC-8004 registries | AI agents, checked against official docs and on-chain reads; conclusions recorded on the issues | [FEEDBACK.md](FEEDBACK.md), [docs/decisions.md](docs/decisions.md) |
| Testnet deploys and transfers | Run by AI agents or people with the team's injected key, within spending limits a person set (dec-2026-12-03-030) | [Deployments](#deployments) |
| This README, FEEDBACK.md, docs translations, video script | Drafted by an AI agent, checked by people | — |
| Video narration | A person, in their own voice | — |
| At run time: the agent council | Claude (Anthropic API): Haiku for Lumen and Nyx, Opus for Kit. Numbers come from deterministic tools | [`server/src/agents/`](server/src/agents/) |

### How it was built

Pull requests merged through #14 (#1, #2, #4–#14) were squash-merged, so `main` shows one commit per pull request;
each pull request's step-by-step commits and its description stay on its page ([merged pull requests](https://github.com/DeSPELL-Admin/familiar/pulls?q=is%3Apr+is%3Amerged+sort%3Acreated-asc)).
Later pull requests are merged with merge commits, so their commits also appear on `main`.

### Code by path

Every file below was written by an AI coding agent from the issue's brief ([docs/prompts/briefs.md](docs/prompts/briefs.md)),
during the event. The issue holds the people's requirements and decisions; the pull request holds the code and its
review.

| Path | What it is | Issue | Pull request |
|---|---|---|---|
| Repository layout, `scripts/with-key.mjs`, CI, `docs/`, `shared/src/chains.ts` | Skeleton, key injection for deploys, checks | DES-815 | [#1](https://github.com/DeSPELL-Admin/familiar/pull/1) |
| [`server/src/replayer/`](server/src/replayer/), `server/data/` | Price replayer (Unichain mainnet replay, Hedera Chainlink) | DES-821 | [#2](https://github.com/DeSPELL-Admin/familiar/pull/2), [#20](https://github.com/DeSPELL-Admin/familiar/pull/20) |
| [`contracts/src/`](contracts/src/) (vault, hook, factory, limits library, adapter), `contracts/test/` | Contracts and their tests | DES-816 | [#4](https://github.com/DeSPELL-Admin/familiar/pull/4) |
| [`contracts/script/`](contracts/script/), `contracts/deployments/` | Deploy scripts for v4 on Hedera, our pools and vaults | DES-818 | [#5](https://github.com/DeSPELL-Admin/familiar/pull/5) |
| [`server/src/agents/`](server/src/agents/) (council, tools, prompts, revert decoder, simulation) | Agent council: Lumen, Nyx, Kit | DES-819 | [#6](https://github.com/DeSPELL-Admin/familiar/pull/6) |
| [`server/src/collector/`](server/src/collector/) | Pool snapshots, wake check, meeting queue | DES-825 | [#7](https://github.com/DeSPELL-Admin/familiar/pull/7) |
| [`server/src/executor/`](server/src/executor/) | Limit check before sending, per-owner agent wallets | DES-826 | [#8](https://github.com/DeSPELL-Admin/familiar/pull/8) |
| [`shared/src/session.ts`](shared/src/session.ts), the owner check on `POST /agents/:owner/identity` | The owner's session (one EIP-712 signature per vault) for routes that act for an owner | DES-826 | [#24](https://github.com/DeSPELL-Admin/familiar/pull/24) |
| [`server/src/hcs/`](server/src/hcs/) | HCS decision log, chunking, Mirror Node read-back | DES-820 | [#9](https://github.com/DeSPELL-Admin/familiar/pull/9) |
| `contracts/src/erc8004/`, `contracts/script/erc8004/`, [`server/src/erc8004/`](server/src/erc8004/) | ERC-8004 identity and reputation | DES-831 | [#10](https://github.com/DeSPELL-Admin/familiar/pull/10) |
| [`server/src/scorer/`](server/src/scorer/) | Scorer and Tier ladder | DES-828 | [#11](https://github.com/DeSPELL-Admin/familiar/pull/11) |
| `server/src/agents/live.ts`, `server/src/index.ts` wiring | Council connected to the scorer, HCS log and executor | DES-828 | [#12](https://github.com/DeSPELL-Admin/familiar/pull/12) |
| `server/src/agents/chat-routes.ts`, `chat-turns.ts`, chat routes in `server/src/http.ts` | Owner's chat over HTTP (the chat itself, `chat.ts`, came with #6) | DES-828 | [#13](https://github.com/DeSPELL-Admin/familiar/pull/13) |
| `web/` | Screens (create a vault, meeting and signature card, ledger) | DES-827, DES-830, DES-829 | [#3](https://github.com/DeSPELL-Admin/familiar/pull/3), [#22](https://github.com/DeSPELL-Admin/familiar/pull/22), [#23](https://github.com/DeSPELL-Admin/familiar/pull/23), [#26](https://github.com/DeSPELL-Admin/familiar/pull/26), [#29](https://github.com/DeSPELL-Admin/familiar/pull/29); fixes [#25](https://github.com/DeSPELL-Admin/familiar/pull/25), [#28](https://github.com/DeSPELL-Admin/familiar/pull/28), [#31](https://github.com/DeSPELL-Admin/familiar/pull/31), [#34](https://github.com/DeSPELL-Admin/familiar/pull/34) |
| `deploy/` | Web and server on one VM with Docker Compose and Caddy (HTTPS) | DES-859 | [#27](https://github.com/DeSPELL-Admin/familiar/pull/27) |
| README, FEEDBACK.md, `docs/prompts/`, `docs/submission/` | Submission documents | DES-832 | [#14](https://github.com/DeSPELL-Admin/familiar/pull/14), [#16](https://github.com/DeSPELL-Admin/familiar/pull/16), [#21](https://github.com/DeSPELL-Admin/familiar/pull/21), and the [later DES-832 pull requests](https://github.com/DeSPELL-Admin/familiar/pulls?q=is%3Apr+DES-832) |

`git log --stat` shows the same mapping commit by commit.

## Deployments

| | Unichain Sepolia (1301) | Hedera Testnet (296) |
|---|---|---|
| PoolManager | `0x00B036B58a818B1BC34d502D3fE730Db729e62AC` (Uniswap's) | `0x4a48f3554Ea195A6D5C6917FF6156168330ecC21` (v4-core 1.0.2, unmodified) |
| FamiliarVaultFactory | `0xd36A6448130389d803d8F34D29acdf0B19Da6Eda` | `0x9290dcdc60E31f0C731FD9Cc13bc44A7411B8623` |
| FamiliarHook | `0x3D41D1c7675B395Aa636216985BbA919Ef22Aa00` | `0x38Cb1825634A4ecd3CC74187BA93DB0D09812A00` |
| Pool id | `0xcca2adb96c66efd7bd37182f1475563622f9426c9361071e4710c7b9486b2433` (tETH / tUSD test tokens, 0.30%) | `0xbf3145f9993a79f0d5203b4cf96315610f6fe92997311712a58c853f1c0d16dd` (tUSD / tHBAR test tokens, 0.30%) |
| Demo vault | `0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E` | `0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC` |
| ERC-8004 Identity / Reputation | `0x3884Baee7c2EDe2727F716efBB50A4E6e53467FC` / `0xB7beB978A8B25fAFE3010B0beCA823a00391894D` (our deploy of the v2.0.0 reference implementation; the agent wallet is agent #1, [`0xec02…906b`](https://unichain-sepolia.blockscout.com/tx/0xec026356674ffe9322cb3e344b6fad22c4cd5d8afba58a7db875d8d4e345906b)) | `0x8004A818BFB912233c491871b3d84c89A494BD9e` / `0x8004B663056A597Dffe9eCcC1965A193B7388713` (official v2.0.0) |
| Agent move transaction | [`0xa653…b251`](https://unichain-sepolia.blockscout.com/tx/0xa653f0b09d7f8d344e985a76f5265eb7dabdc5edc85a8b493f09443bd8a7b251) (an executor test move at Tier 1, sent by the agent wallet from a script, not from a council meeting) | [`0x212a…f1b8`](https://hashscan.io/testnet/transaction/0x212aee1eaa9b1bdbce115c9a3c6dd408d985fe4956c9fedbb9de34186b59f1b8) (14:30 UTC) and [`0x6ba5…dded`](https://hashscan.io/testnet/transaction/0x6ba599875aa250ff13f7f9260bca8207c89a534dc4dd4cb2e62e7faba103dded) (08:49 UTC), each with a [demo flow](#part-of-the-hedera-testnet-pools-trading-is-a-demo-flow) |
| HCS topic (council records) | The same Hedera topic (one topic for both chains) | [`0.0.11718992`](https://hashscan.io/testnet/topic/0.0.11718992) |
| Scorer transactions (ERC-8004 results for those moves, one each for Kit, Lumen, Nyx) | None on Unichain Sepolia yet. Three entries per scored move are checked on anvil: [`scorer/anvil.e2e.ts#L730-L768`](server/src/scorer/anvil.e2e.ts#L730-L768) | Agent #227. 14:30 move: Kit [`0x1a59…e167`](https://hashscan.io/testnet/transaction/0x1a59e08502896d30575e0c104ecdfb00a44f10a39445644aff5a44163cbbe167) · Lumen [`0xc789…128f`](https://hashscan.io/testnet/transaction/0xc7892c9a34575cb005b5c6a1045d6a66b7477c3d19ed6309c8e8ed2f2839128f) · Nyx [`0xacf5…f3a7`](https://hashscan.io/testnet/transaction/0xacf55fbdf0f15626a613bf30f798872db59ff7a94b64754664c33e217bb7f3a7); 08:49 move: Kit [`0x9a7a…401f`](https://hashscan.io/testnet/transaction/0x9a7a79966751909972030c780d3e7253db8eef23d451d64750559952a190401f) · Lumen [`0x4757…ef53`](https://hashscan.io/testnet/transaction/0x4757de714545713531eb874a6be1edda5bfac705d2d1e93cef0e10163af8ef53) · Nyx [`0x4240…df21`](https://hashscan.io/testnet/transaction/0x4240243bdda8678bdf5c264756c53334e8607b81fe4de71d59dac868fedfdf21) |
| Owner-signed move transaction | Not on chain yet. Checked on anvil with the same contracts: the owner signs, the agent wallet sends, `Rebalanced` mover = Signature ([`executor/anvil.e2e.ts#L408-L459`](server/src/executor/anvil.e2e.ts#L408-L459)) | Not on chain yet (same anvil test) |
| Hook revert (over-limit move) | Not on chain: the executor checks the limit first and never sends an over-limit move ([`executor/anvil.e2e.ts#L378-L406`](server/src/executor/anvil.e2e.ts#L378-L406)). The hook's revert is checked in Foundry: [`FamiliarVault.t.sol#L46-L61`](contracts/test/FamiliarVault.t.sol#L46-L61) | Not on chain (same tests) |

Deploy records: [`contracts/deployments/`](contracts/deployments/).

## Run it

### Requirements

- Node 24 (`.nvmrc`), pnpm 10 (`corepack enable` or `npm i -g pnpm@10`)
- Foundry (`forge`)
- Docker (for the server image)

### Quick start

```sh
pnpm install --frozen-lockfile   # also installs Solidity deps (forge-std) for contracts/
pnpm dev                         # web http://127.0.0.1:3401 · server http://127.0.0.1:3402/health
```

Environment variables are listed by name in [`.env.example`](.env.example). Put server values in `.env.local` at the
repository root and `NEXT_PUBLIC_*` values in `web/.env.local`; both are gitignored. Each server part stays off until
its variables are set, and says why in its status route.

### Checks

| Command | Does |
|---|---|
| `pnpm verify` | The gate: Biome lint + `forge fmt --check`, typecheck, unit tests (`node --test`, `forge test`), builds |
| `pnpm test` | Unit tests in every package, including `forge test` |
| `pnpm --filter @familiar/server test:anvil` | Executor, scorer and ERC-8004 end to end against the real contracts on anvil |
| `pnpm --filter @familiar/server council:demo` | Agent meetings on a scripted model and fake chain, one HTML page per scenario |
| `pnpm format` | Apply Biome and `forge fmt` |
| `pnpm docker:server` | Build the server image |

CI runs `pnpm verify`, a server image `/health` check and a web image render check on every pull request.

### Server image

The same image runs locally and on the VM. Build from the repository root so `shared/` is in the context:

```sh
docker build -f server/Dockerfile -t familiar-server .
docker run --rm -p 3402:3402 --env-file .env.local familiar-server
curl http://127.0.0.1:3402/health
```

### Deploy to the VM

The live app runs on one GCP VM (e2-medium, Ubuntu 24.04, Docker compose): [`deploy/compose.yaml`](deploy/compose.yaml)
starts the server, the web app ([`web/Dockerfile`](web/Dockerfile), Next.js standalone) and Caddy in front. Caddy serves
the web app at `/` and passes only `/health` to the server. The browser talks to the web app alone; its `/api` routes
reach the server over the compose network (`SERVER_URL=http://server:3402`), so the server is not exposed and there is
no CORS to configure.

```sh
scripts/deploy-vm.sh            # ships the committed HEAD (git archive over ssh), builds on the VM, checks / and /health
scripts/put-server-env.sh \
  --as CAPTURE_PRIVATE_KEY=SCORER_PRIVATE_KEY,HEDERA_OPERATOR_KEY,REPLAYER_PRIVATE_KEY \
  <env file>...                 # once, or when a secret changes; prints names only, never values
```

`put-server-env.sh` merges the files in order, sends only the server names from `.env.example` that have a value,
and lists the names the live app still needs. Non-secret settings (council model, Hedera pool, factory, HCS topic) are
committed in [`deploy/server-settings.env`](deploy/server-settings.env), Unichain's pool and factory with them. The
Unichain replayer steps every 10 s there (default 2 s) so its swaps spend less of the testnet ETH.

On the VM, in the `ubuntu` user's home:

| Path | What |
|---|---|
| `~/familiar/src/` | The repository at the deployed commit (`REVISION`), synced on every deploy |
| `~/familiar/server.env` | The server's secrets (mode 600). Only on the VM: not in the repository, the images or the web bundle |
| `~/familiar/site.env` | `SITE_ADDRESS=<domain>` once DNS points at the VM; Caddy then gets the HTTPS certificate by itself and redirects HTTP to HTTPS. Without it, plain HTTP on port 80 for any host |

Every service restarts `unless-stopped` and Docker starts on boot, so a VM reboot brings the app back. Logs:
`ssh familiar-dev 'cd ~/familiar/src && docker compose -f deploy/compose.yaml logs -f'`. The server keeps chats and
signature requests in memory, so a redeploy clears them.

### Testnet deploys

The deploy key is never stored in this repo or passed as an argument. Run deploy commands through
[`scripts/with-key.mjs`](scripts/with-key.mjs), which reads the team's injected key file and hands the key to the
command as `DEPLOYER_PRIVATE_KEY` (masked in output; nothing else from the key file reaches the command). Load the
project env first so Forge can resolve RPC URLs. From `contracts/`:

```sh
node --env-file=../.env.local --env-file=<team key file> ../scripts/with-key.mjs -- \
  forge script script/<Script>.s.sol --rpc-url unichain_sepolia --broadcast --slow --sender <deployer address>
```

On Hedera use `--rpc-url hedera_testnet` and add `--legacy`. `--sender` is required: Forge deploys the linked vault
library from it before `run()`, and `DeployFamiliar` checks this. Each script's header has its exact command.

1. On Unichain Sepolia only: record Uniswap's PoolManager (`0x00B036B58a818B1BC34d502D3fE730Db729e62AC`) as
   `poolManager` in `contracts/deployments/1301.json`. Otherwise `DeployV4` deploys a PoolManager of its own.
2. `DeployV4`: on Hedera, the unmodified v4-core 1.0.2 PoolManager; on both chains, the v4-core test routers.
3. `DeployFamiliar` with `SCORER_ADDRESS` set to the address of the server's `SCORER_PRIVATE_KEY`. The factory fixes
   it, and every vault takes Tier updates only from it (it defaults to the deployer).
4. `CreatePool`, then `CreateVault`.
5. `DeployERC8004`: finds the official registries on Hedera and sends nothing; deploys them on Unichain Sepolia.

Steps 2–4 record addresses in `contracts/deployments/<chainId>.json`, step 5 in `<chainId>-erc8004.json`.
Recorded contracts are reused on a re-run.

## License

Our code is MIT (`package.json`, SPDX headers). Dependencies keep their own licenses: v4-core's PoolManager is
BUSL-1.1 (non-production use allowed), which is why it runs only in tests and on testnets here.
