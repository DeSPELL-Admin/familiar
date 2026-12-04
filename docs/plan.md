# Familiar — Plan

> English translation of the planning document written before the event (2026-12-02/03, Korean original).
> Numbers are first defaults and will be tuned during testing. Later decisions override this plan;
> see [decisions.md](decisions.md). In particular, the Hedera pool follows a live oracle price instead of a
> mainnet replay (dec-2026-12-03-020): the Chainlink HBAR/USD feed, since Pyth dropped Hedera (DES-821, 12-04).

## One line

**An AI liquidity vault whose agents earn autonomy by results.**

A team of agents decides whether to move an LP range or to pull out. Good results grow the share of the vault they may
move on their own; bad results shrink it. Any move above the limit runs only after the human signs. The name is
Familiar: like a spirit familiar beside a wizard, it tends the LP within limits its owner sets.

| Prize | Amount |
|---|---|
| Hedera — Smartest DeFi Agent (3 teams) | $7,000 |
| Uniswap — Build with Uniswap (3 teams) | $3,000 |

Submission deadline: 2026-12-07 02:00 KST. Track: Building from Scratch (4 days).

## Problem: providing liquidity pays, but needs constant watching

### What liquidity provision is

Exchanges like Uniswap hold pools of tokens that people swap against. If I deposit ETH and USDC into a pool, I earn a
share of every swap (for example 0.3%) as a fee — like leaving goods at a shop and earning a commission on each sale.

### You choose a price range

On Uniswap v3/v4 you deposit into a range such as "use my money only while ETH is between $1,800 and $2,000". The
narrower the range, the more fees the same money earns.

When the price leaves the range, the money stops being used, fees drop to zero, and only one token is left: all USDC if
the price went up, all ETH if it went down. Someone has to move the range.

### The resulting problems

- **It needs constant watching.** Prices move day and night. If the price leaves the range while you sleep, you miss
  all fees for that time.
- **Deciding whether to move is hard.** Every move costs swap fees and locks in any loss so far. Moving often bleeds
  costs; moving late misses fees. In a crash it can be better to pull out entirely.
- **Today's tools are one of two kinds.** Rule-based vaults ("always re-center when out of range") ignore context and
  rack up costs every time the price wiggles. Handing keys to an AI bot gives no insight into what it did or why, and
  one large mistake can lose everything.

### One situation, three responses

$1,000 sits in the 1,800–2,000 range. At 3 a.m. ETH rises to 2,050. (Illustrative numbers.)

| Who | What they do | Result |
|---|---|---|
| A person managing it by hand | Asleep; looks at 9 a.m. | Six hours of zero fees; the $1,000 is all USDC by then |
| Rule-based vault | Moves to 2,000–2,200 at once. Price returns to 1,960 thirty minutes later, so it moves again | Two move costs, two locked-in losses |
| Familiar agents | Look at volume and trend to judge whether it is a spike. Wait 30 minutes; the uptrend holds, so they move the range and record why | No wasted moves, and anyone can verify the reasoning |

### What agents solve, and the new risks they bring

"Wait, widen or pull out" cannot be decided by one rule, and a person cannot watch 24 hours a day. That gap is the
agent's job. Giving money to an AI creates new risks, so Familiar guards against those too.

| Problem | How Familiar handles it |
|---|---|
| Needs constant watching | Agents read price, volatility, volume and pool state every few minutes |
| Hard to decide whether to move | Three agents argue instead of one rule: analysis proposes, risk pushes back, execution picks one of move / widen / pull out / wait |
| New risk: you don't know what the AI did or why | Every decision's reasoning goes to Hedera HCS where anyone can check it |
| New risk: one big AI mistake ends everything | The share the agents may move alone is set by their record (the Tier ladder). A Uniswap hook enforces the limit on-chain, and large moves need the human's signature |
| New risk: no reason to trust an unknown AI | At first every move needs a signature. Autonomy grows only after a record of beating "do nothing" |

## Tier ladder: autonomy is set by results

Defaults, deliberately small so the demo shows tiers moving up and down. The same tier values apply on both chains.

| Tier | Share the agents may move alone (of the vault) | Range move per action | Cooldown | Promotion condition |
|---|---|---|---|---|
| 0 | 0% | none | — | Starting tier. Every move needs the human's signature |
| 1 | 10% | ±1× range width | 30 min | 4 of the last 5 decisions beat "do nothing" |
| 2 | 25% | ±2× range width | 15 min | Same condition again at Tier 1 |
| 3 | 50% | ±4× range width | 5 min | Same condition again at Tier 2 |

**Demotion:** losing to "do nothing" by more than 1% even once drops one tier immediately. Up slowly, down at once.

### The user can set the tier at any time

- The record only moves the tier automatically; the user can set any tier 0–3 directly at any time.
- Lowering takes one chat line and applies at once: "don't act alone today" → Tier 0.
- Raising needs a signature. The user may raise it even before a record exists. The agents cannot ask to be raised.
- A user-set tier still drops one step on a >1% loss, with a chat notice. Whether to raise it again is the user's call.
- Who changed the tier (record or user) is written to HCS and can be filtered in the ledger.

## Presets: pick a temperament, not numbers

Users do not set tiers and wake-up conditions one by one. When creating a vault they pick one of four presets, which
sets those numbers at once. The price range is chosen separately in the next chat step (default: Normal ±5%). A preset
only sets the ceiling the record can reach automatically. The user can still set the tier directly; the promotion and
demotion rules, the immediate drop on a >1% loss, and the hook's checks are the same for every preset.

| Preset | For whom | Max tier | Wake distance to range edge | Rule-hold note (no meeting) |
|---|---|---|---|---|
| Watch | Wants to see what the AI does first | 0 — sign everything | 2% | 60 min |
| Careful | Delegates a little, decides big moves | 1 — 10% alone | 1.5% | 60 min |
| **Normal (default)** | The default first choice | 2 — 25% alone | 1% | 30 min |
| Active | Delegates more when the record is good | 3 — 50% alone | 0.5% | 15 min |

### Changing presets

- Toward more caution: one chat line, applied at once. "Be conservative this week" → Careful, until 12-09.
- Toward more aggression: needs a signature. The agents cannot raise it themselves.
- With an end date, the vault returns to the original preset on that day, following the same rules.
- Every preset change is written to HCS.

### The range is chosen in chat

After the preset, the agent shows a range card in the chat. Like an add-liquidity screen, it overlays the range and the
current price on a histogram of where the price spent the last 7 days. Options: Wide ±10%, Normal ±5% (default,
recommended), Narrow ±3%, Custom. Each choice updates "time in range over the last 7 days" and "fee multiple vs. Wide".
Plain language works too: "a bit narrower".

- When the agents move the range, they keep the chosen width. Changing the width is the human's call.
- After creation, widening takes one chat line; narrowing needs a signature (same rule as presets).

## One loop

| Step | What | Where it is recorded |
|---|---|---|
| Observe | Read price, volatility and pool state (liquidity, tick, fees) every few minutes | Input hash |
| Decide | Analysis agent proposes, risk agent pushes back, execution agent picks move range / pull out / hold | HCS decision record |
| Permission check | Compare against the current tier's limits. Inside: act alone. Outside: hand to the human | Server and hook |
| Execute | On both chains the hook re-checks the limit and passes or reverts. Out-of-limit decisions pass only with the user's MetaMask signature | Chain transaction |
| Score | After a set time, compare with "do nothing", score, and move the tier up or down | HCS ledger |

## User journey: sign everything at first, delegate as results accumulate

The user has provided liquidity before but is tired of moving ranges by hand every time the price leaves.

| Moment | What the user does and sees | What happens behind | Concern and answer |
|---|---|---|---|
| Create vault | Picks a pool and a preset (Watch / Careful / Normal / Active), then picks a width on the range card in chat (default Normal ±5%). Connects one MetaMask account; the same address works on Unichain and Hedera | Vault settings become the first HCS record | "Can I trust an AI with money?" → It starts at Tier 0, so every move needs my signature |
| Deposit | Deposits test tokens; positions appear on both chains | Liquidity added to the v4 pool on each chain. A per-user agent wallet is created and registered as vault operator | — |
| First decision signature | A decision card shows what (range 1,820–1,980 → 1,900–2,060), why (summary of the three agents' exchange), and expected outcome of holding vs. moving. The user checks and signs | Decision recorded → executed → scored after the set time | "Why move?" → The reasoning and the risk agent's objection are on the card |
| Tier up | Notice: "4 of 5 decisions beat doing nothing. The agents may now move up to 10% of the vault alone." Accept, or switch to a more careful preset | Ledger written to HCS; tier value raised on both chains | "Does it suddenly take over everything?" → One tier at a time, only up to the chosen preset's maximum |
| Acting alone | Nothing to do. The activity feed shows "moved alone" with a transaction link | Hook checks per-tier share, width and cooldown, then passes | "What if it secretly makes a big move?" → Over the limit, the hook reverts on-chain |
| Large move signature | Volatility spikes; the agents propose "pull 60% of the vault". Out of limit, so a MetaMask signature request arrives | Signature request created; the signed decision is sent to the vault and the hook executes after checking | "What if I'm away?" → Signature requests expire; nothing happens after expiry |
| Tier down | Notice: "This decision lost 1.4% vs. doing nothing. Dropping to Tier 1." The ledger shows which decision lost | Immediate drop, reason written to HCS | "What if it keeps being wrong?" → Down is immediate. Pinning Tier 0 or withdrawing is always possible |

### Observers' journey (judges, other agents)

Clicking "View record" on a decision row opens the HCS message on HashScan. Compare the input hash and decision with the
screen, and use the Uniswap transaction link on the same row to see the transaction the hook passed or reverted. The
ledger lives in the same HCS topic, so anyone can follow why a tier changed.

### Uniswap side: the chain enforces the limit (same contracts on both chains)

- A pool of two test tokens on the v4 PoolManager on Unichain Sepolia (1301). The same contracts go to Hedera.
- **FamiliarVault** — one per user. Holds funds and positions, takes decisions sent by the agent wallet and calls
  `modifyLiquidity`. Withdrawals go only to the user.
- **FamiliarHook** — in `beforeAddLiquidity` / `beforeRemoveLiquidity`, allows only the vault and reverts when the
  per-tier share, move width or cooldown is exceeded.
- Out-of-limit decisions pass only with the user's EIP-712 signature attached. Signatures expire.
- The demo deliberately sends an out-of-limit decision so the hook blocks it, then shows it passing after the user signs.

Submission: public repo, FEEDBACK.md, the Uniswap feedback form, and hook/vault code lines in the README.

### Hedera side: agents execute, HCS records

- Deploy the same v4 contracts (PoolManager, FamiliarHook, FamiliarVault) to the testnet (296) EVM. Test the deployment
  in the first two hours; if it fails, create the pool with the SaucerSwap V2 factory and let the vault do the checks.
- The agent wallet moving the range in this pool is the prize's required "DeFi action decided and executed by AI".
- Users connect with MetaMask only. ECDSA keys mean the Hedera account uses the same 0x address. HashPack is not needed.
- One HCS topic holds decision records and the ledger, verifiable by anyone on HashScan and the Mirror Node.
- Scheduled transactions (ScheduleCreate) are out of scope; added only if time remains. They are not in the prize
  requirements or bonus criteria.

Submission: public repo, README (setup, architecture, decision method), video under 5 minutes.

## Architecture: what runs where

Three layers: the screen people see, one program on our server, and the two chains. We create our own pools on-chain
instead of borrowing others', and prices move by replaying mainnet history.

### Components

**People and outside**

- Web app (browser): vault list, chat, range card, signature card, ledger.
- MetaMask (user wallet): same address on both chains; deposit, withdraw, sign out-of-limit decisions.
- LLM API: called only during decision meetings; never sees keys.

**Our server — one always-on Node program**

- Collector: one log subscription per chain, only for pools that have vaults.
- Pool snapshot: per pool, same shape on every chain, with a hash.
- Wake check: numeric comparison every minute — near edge, out of range, sudden change. No timer meetings.
- Queue: out-of-range first; one meeting per vault at a time.
- Decision meeting (only when woken): analysis once per pool (shared by vaults on the same pool); risk and decision per
  vault.
- Permission check: tier share, move width, cooldown.
- Executor: per-user agent wallet.
- Scorer: after a set time; writes tier values, HCS and ERC-8004.
- Replayer (demo): swaps in our pools to follow mainnet prices.

**Chains** — Unichain Sepolia (Uniswap v4) and Hedera testnet (EVM + HCS), same contracts and same deploy scripts:
FamiliarVault (per user, limit checks), PoolManager (our v4 pool), FamiliarHook (the same checks again), ERC-8004
(identity and reputation). Hedera also hosts the HCS topic (decision and ledger records, verifiable on HashScan).

The only always-running part is the deterministic pipeline from collector to queue. Only decision meetings call the
LLM, and money lives only in on-chain vaults. The server can send only "move range" through the agent wallet, and the
hook enforces the limit on-chain.

### In order

0. **Market simulation** — the replayer targets historical mainnet price paths and swaps in our pool until its price
   matches, so testnet pools move like real ones.
1. **Collector** — per chain, receives the PoolManager `Swap` events once per block and updates price, tick, liquidity
   and volume for pools with vaults. Unichain via RPC logs, Hedera via Mirror Node logs; StateView is read directly only
   when a pool is first registered.
2. **Pool snapshot** — stored in one shape regardless of chain, with a hash. Agents and the scorer read only this.
3. **Three agents** — analysis proposes, risk pushes back, decision consolidates.
4. **Permission check** — deterministic code, not AI: current tier share, range move width, cooldown.
5. **Executor** — inside the limit, the executor sends at once and the Uniswap hook blocks again on-chain. Outside the
   limit, a signature card appears and the hook passes only decisions the user signed with MetaMask. Same on both chains.
6. **HCS** — every decision records the snapshot hash, the three agents' reasons, the action and the result.
7. **Scorer** — after a set time, compares against "had we held" using the same snapshot record and raises or lowers
   the tier on both chains. The same result goes as one line to that chain's ERC-8004 reputation registry, pointing at
   the HCS record.

### When agents wake: the collector is always on, agents only when called

Only deterministic code runs every minute. A decision meeting (and the LLM) runs only when a condition below matches,
then the agents sleep again. Agents hold no memory; each wake they receive the snapshot, recent record, preset and
recent chat afresh. The wake reason is also recorded on HCS.

| Wake trigger | Example (Normal preset) | Who wakes |
|---|---|---|
| Price near the range edge | Within 1% of the edge | All three |
| Price out of range | Zero fees begin | All three |
| Sudden market change | 1h volume or volatility at 2× normal | All three |
| User message | "Why not move?" / "Move now" | Questions: decision agent only. Action requests: all three |
| Signature result | Signed / rejected / expired | Decision agent only (notify and execute) |

- **No wake during cooldown:** after an execution (30 / 15 / 5 minutes by tier) market signals are ignored. User
  messages are still answered.
- **One at a time:** one meeting per vault. Signals during a meeting are batched into the next.
- **No timer meetings:** a vault in range with no signal holds by rule: no LLM, nothing on HCS. The wake log notes it
  once per preset interval (the table above).
- **30 minutes between automatic meetings** per vault, counted from the last meeting of any kind (the owner's chat
  included). A signal inside the gap is logged once and meets when the gap ends if it is still on. The owner's message
  always meets at once. A restart keeps the gap: the server reads each vault's last meeting back from HCS first.
- **A signal wakes once:** a signal still on after the meeting that handled it does not call another until it clears
  and comes back, the market shifts, or the owner asks.
- **The reference price is not a wake signal:** Nyx checks pool against reference inside every meeting; on Hedera the
  replayer puts the pool back on the reference only when it is more than 2% off.
- **Holding is recorded too:** a meeting that ends in "no move" goes to HCS as a one-message summary (input hash,
  wake, tier, range, Nyx's verdict, blocking checks, the decision agent's reason). A move goes in full, compressed
  behind a readable header line (5–7 messages instead of about 32). Holds are not scored.
- **Cost:** calling the LLM every minute is over 4,000 calls per vault per day. Wake conditions bring it to dozens; the
  rules above bring a quiet vault to none.
- **Where it runs:** a one-minute loop does not fit request-based hosting, so one small always-on server runs one Node
  program.

### Where limits are enforced: hook pools for the hackathon, existing pools if it works

A v4 hook is attached only when a pool is created; it cannot be added to an existing ETH/USDC pool. Enforcing limits
with a hook means creating our own hooked pool (creating a pool does not make us its admin). But if a deep pool for the
same pair exists, routers send trades there and the new hook pool gets almost none. That is why LP management vaults
(Arrakis, Gamma, Steer, Charm) deposit into existing pools without hooks and keep rules in the vault. So the limit check
is factored into one library that both the hook and the vault use.

| Layer | Role | Hackathon |
|---|---|---|
| FamiliarVault | Holds funds and all positions; applies the same rules to any pool through the limit-check library. The source of truth for limits | Built |
| Pool adapter | Wraps add / remove / collect per pool type: v4 (with or without hook), v3-style (Uniswap v3, Hedera SaucerSwap V2) | Slot only; v4 implemented |
| FamiliarHook | The same check again on our pool — defense in depth that also blocks moves bypassing the vault. Fixed fee, no admin functions (we cannot change fees or limits either) | Built; center of the demo |
| Agents | Besides moving ranges per pool, "move between pools" (withdraw from A, deposit to B). Costs fees and gas, so it has its own limit (e.g. up to 25% even at Tier 2, signature above) | Range moves only. If time remains, attach one existing Unichain v4 pool for one cross-pool scene |

**Hackathon:** we show the hook to Uniswap judges, and Hedera has no v4 so we must create pools anyway — hook pools plus
the replayer. The README and video state that record and fees are numbers on replayed trades.

**If it works:** the vault deposits into busy existing pools and enforces limits itself. Our hook pool remains one of
them, and agents allocate between pools. Records are scored per pool and combined; the collector subscribes to more
pools. HCS and ERC-8004 records gain a pool id.

### Scaling pools and vaults: one collector per chain, cost is meetings

Many users with vaults on many pools barely add collector work: in v4 every pool lives in one PoolManager, and each
`Swap` event carries the pool id, price, tick and liquidity. What grows is the number of LLM meetings, so the savings go
there.

| Layer | Scales with | How it is handled |
|---|---|---|
| Collection | Number of chains (2) | One PoolManager log subscription per chain; pools are not read one by one |
| Snapshot and wake check | Pools with vaults | Built once per pool and shared by its vaults. Pools with zero vaults are dropped. Wake checks are cheap numeric comparisons |
| Decision meeting (LLM) | Vaults woken | Analysis runs once per pool and snapshot and is shared. Risk and decision run per vault, since range, preset and tier differ |
| Execution | Vaults executing | Agent wallets are per user, so nonces do not collide |

- **No routine meetings:** a 30-minute meeting on 1,000 vaults would be 48,000 LLM meetings per day. A vault with no
  signal holds by rule instead, and automatic meetings are at least 30 minutes apart per vault.
- **Burst control:** when one price move wakes many vaults, queue them and cap concurrency. Order: out of range → near
  edge → sudden change.
- **Model split:** small model for analysis, large model only for the decision.
- **Pool count is capped:** on-chain limits need FamiliarHook on the pool, and hooks are fixed at pool creation, so only
  our hook pools can be registered. The hackathon uses an allow-list (our two pools).
- **Growth path:** one program for the hackathon. Later split into per-chain collectors → queue → several meeting
  workers, same structure.

### Wallets and keys: independent per user, same address on both chains

The user uses one MetaMask address on both chains. Each user also gets their own agent wallet; the same key gives the
same address on both chains. The LLM never sees keys and only outputs decisions as text. Signing is done by the
executor, a deterministic program.

| Key | Held by | Can | Cannot |
|---|---|---|---|
| User wallet | Human, MetaMask | Deposit, withdraw, sign out-of-limit decisions, raise preset | — |
| Agent wallet | Server executor, one per user (HD path m/44'/60'/0'/0/&lt;user index&gt;) | Send "move range" to its own user's vault. Holds gas only | Withdraw, send elsewhere, touch other vaults, raise the tier |
| Scorer key | Server scorer | Write tier values, HCS records, ERC-8004 reputation | Move positions |
| Replayer wallet | Server, demo only | Swap in our pools to move the price | Touch vaults |

For the hackathon the master seed sits in a server environment variable and only testnets and test funds are used. The
README says so; a product would move this to KMS or MPC. If an agent wallet key leaks, the attacker can only move ranges
within the limit in that user's vault.

### Our pool + price replay: fixing frozen testnet pools

| | Someone else's testnet pool | Our pool + price replay |
|---|---|---|
| Price movement | Almost no trades; frozen | Follows a real day's path |
| Re-shooting the demo | Depends on the day | Replaying the same record gives the same scene |
| Fast-forward | Impossible | 1 minute played as 2 seconds, several decisions in a 3-minute video |
| Setup | Check address and liquidity | Build test tokens, pools and the replayer (half a day) |
| Disclosure | — | README and video: "prices are a mainnet replay" |

### Pool creation order

- **Unichain:** deploy two test tokens → create a pool with FamiliarHook on the v4 PoolManager at a starting price →
  the vault adds the first liquidity.
- **Hedera:** first choice is deploying the same v4 contracts to the Hedera EVM (hook address mined with CREATE2).
  Otherwise create our token pool with the SaucerSwap V2 testnet factory and let the vault do the checks. Tokens are our
  own ERC-20s, so no token association is needed.
- **Replayer wallet:** holds plenty of test tokens and swaps the difference between target and current price.

### Snapshot the agents receive (example)

```jsonc
{
  "vault": "eth-usdc-unichain",
  "at": "14:31:58",
  "price": 1987.4,        // current price
  "myRange": [1800, 2000], // my range
  "inRange": true,         // inside the range?
  "toEdge": 0.006,         // 0.6% to the edge
  "volume1h": 2.1,         // 2.1x usual
  "vol24h": 0.031,         // daily volatility
  "feesEarned": 4.12,      // accrued fees (USD)
  "hash": "0x9c1e…"        // recorded on HCS too
}
```

The shared TypeScript types for this live in [`shared/src/snapshot.ts`](../shared/src/snapshot.ts).

## Prize fit

| Requirement / bonus | What we show |
|---|---|
| Hedera: at least one DeFi action decided and executed by AI (testnet allowed) | The agent wallet moves the range in the v4 pool on Hedera |
| Hedera bonus: reacts to real-time data | Reads price, volatility and pool state every few minutes and decides |
| Hedera bonus: spending limits, human approval for large moves | Tier ladder + presets; out-of-limit moves pass the hook only with the user's MetaMask signature |
| Hedera bonus: HCS decision records | Every decision's input hash, reasons, action and tier; the ledger |
| Hedera bonus: multiple agents cooperating and competing | Analysis, risk and execution agents propose and push back |
| Extra: agent identity and reputation standard (ERC-8004) | Identity and reputation registries on both chains with the same script. One agent identity; one reputation line per scoring result (vault address tag, evidence = HCS record). The hook does not read 8004 |
| Uniswap: build on the Uniswap stack | A v4 hook enforces the vault policy on-chain |
| Uniswap: public repo, FEEDBACK.md, form, README code lines | On the submission checklist (12-06) |

## 3-minute demo script

| Time | Scene |
|---|---|
| 0:00 | Deposit test funds. The agents start at Tier 0, and the first decision asks for a signature |
| 0:35 | The price leaves the range; the agent team exchanges reasons and picks "move range". The decision lands on HCS |
| 1:10 | The record builds and the tier rises to 1. Small rebalances run alone and the Uniswap hook passes them |
| 1:45 | An out-of-limit decision is reverted by the hook. It turns into a signature request; after the MetaMask signature the hook passes it. Same scene on Hedera |
| 2:25 | One bad decision drops the tier at once. Decision records and the ledger are checked on HashScan |
| 2:55 | Summary: agents earn autonomy by results, and the chain enforces the limits |

## Four-day schedule

| Day | Work |
|---|---|
| 12-03 | New repo; test tokens, our v4 pool, limit-check library (shared by hook and vault), FamiliarVault (v4 adapter), FamiliarHook and tests (Foundry); Unichain Sepolia deploy; Hedera deploy test (2 hours); price replayer |
| 12-04 | Collector and pool snapshot, agent team and decision format, scorer, HCS topic write/read |
| 12-05 | Same v4 contracts and pool on Hedera (depending on the 12-03 test), user signature approval flow, presets and tier ladder wiring. Afternoon: ERC-8004 identity and reputation on both chains (first to cut if late) |
| 12-06 | Screens (vault, decision record, ledger), README and FEEDBACK.md, video recording |
| 12-07 | Submit before 02:00 KST. Making the repo public is done by a human |

## Open questions (at planning time)

- Whether v4 deploys to the Hedera EVM as-is (transient storage, CREATE2 hook address, 24 KB contract size). If not,
  the SaucerSwap V2 factory address.
- Whether sending HBAR to a MetaMask address auto-creates a Hedera account (HIP-583).
- Whether the v4-core license allows deployment on testnets for a hackathon (read the original text).
- Where to get mainnet price history for the replay (ETH and HBAR, one day).
- The Unichain Sepolia v4 StateView address; how to stream contract logs for one address from the Hedera Mirror Node,
  and its rate limits.
- Unichain Sepolia v4 deployment addresses.
- Whether ERC-8004 registries already exist on Unichain Sepolia and Hedera testnet (if not, deploy the reference
  implementation with the same script), and whether they stop an agent owner from rating their own agent (if so, use a
  separate scorer address).

## Known limits

- Tier values are written to both chains by a single scorer key. Stated in the README; left as future work.
- Scores are results on our pools replaying mainnet prices, not real-market returns. With no outside trades, fees come
  only from replayer swaps.
- In-limit execution has no human signature. Only testnets and test funds are used.
- A hook pool splits volume with the existing deep pool for the same pair and gets almost no trades in a real market.
  The product direction is depositing into existing pools with the vault enforcing limits; the hackathon code only
  builds the slots for that (limit-check library, pool adapter).

## How it differs from past winners

- OniBlock (Tokyo, 3rd): the AI sets fees and loses permission when wrong. Familiar moves positions, and permission can
  also grow.
- Poincaré and Aven are fixed formulas. Familiar is an agent that judges.
- No project has yet won both the Hedera and Uniswap prizes together.
