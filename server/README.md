# server

One always-on Node 24 program. TypeScript runs directly with Node's type stripping (no build step), so use only
erasable syntax (no `enum`, `namespace` or parameter properties) and import local files with the `.ts` extension.

```sh
pnpm dev:server          # from the repo root; loads ../.env.local if present
pnpm --filter @familiar/server test
```

## Where things go

Each part gets its own folder under `src/` when its issue starts. Keep modules talking through `@familiar/shared` types
rather than reaching into each other.

| Folder (planned) | Part | Issue |
|---|---|---|
| `src/replayer/` | Price replayer (Unichain mainnet replay, Hedera Chainlink). See below | T5 |
| `src/collector/` | Swap log subscription per chain, pool snapshots, wake checks, queue. See below | T6 |
| `src/agents/` | Agent council: analysis, risk, decision (Claude) | T7 |
| `src/executor/` | Permission check, executor, per-user agent wallets. See below | T8 |
| `src/hcs/` | HCS decision log: one topic for decisions and tier changes, read back from the Mirror Node. See below | T9 |
| `src/scorer/` | Scoring against "hold" and the Tier ladder | T10 |

Existing files: `src/index.ts` (entry), `src/config.ts` (env), `src/http.ts` (HTTP routes; add yours here).

## Price replayer (`src/replayer/`)

Steers our testnet pools towards a reference price by swapping through the v4-core test router (`PoolSwapTest`) with
the replayer wallet; each swap uses the target price as its `sqrtPriceLimitX96`, so it lands on the target.

| File | Does |
|---|---|
| `record-unichain.ts` | Records the Unichain mainnet ETH/USDC v4 pool into `data/unichain-eth-usdc-1m.csv` (`node src/replayer/record-unichain.ts --days 14`) |
| `clock.ts` | Maps wall time onto the record: 7-day look-back, then 1 recorded minute per 2 s, looping. Realized volatility |
| `driver.ts` | Reads a pool (PoolManager `extsload`, no StateView needed), plans and sends the swap, adds background liquidity |
| `feeds.ts` | The live reference source: Chainlink HBAR/USD `latestRoundData` on Hedera |
| `followers.ts` | One step per chain: Unichain follows the record, Hedera follows the Chainlink price, pausing when it stops counting (shared `referenceFreshness`) |
| `index.ts` | Settings from env, the running `Replayer`, status and 7-day history for agents |
| `seed-liquidity.ts` | Adds the wide background position: `node --env-file=<env> src/replayer/seed-liquidity.ts --chain unichain-sepolia --liquidity 5e17 [--dry-run]` |

HTTP: `GET /replay` returns each chain's status (`following`, `paused` with the reason, or `off`), reference price, pool
price and last transactions. `GET /replay/history?minutes=10080` returns the Unichain reference closes up to the minute
playing now, with 24-hour and 7-day realized volatility (what the analysis agent reads).

Settings are in [`.env.example`](../.env.example) under "price replayer". It stays off unless `REPLAYER_ENABLED=true`;
a malformed setting turns it off with the reason in `GET /replay` and leaves the rest of the server running.

Background liquidity goes through the v4-core test router, so the position is owned by the router (keyed by salt), not
by the replayer wallet, and anyone who calls the router with the same key, ticks and salt could remove it. That is
acceptable here: it is test tokens and the vaults' own positions are unaffected. With
`*_REPLAY_BACKGROUND_LIQUIDITY` set, the replayer checks the pool's in-range liquidity before every step and adds that
amount again around the current price when it falls under half, so removed (or out-of-range) background liquidity comes
back within one step. Refills are at least 10 minutes apart and at most 3 per run; past that the replayer pauses with
the reason, so someone removing the position on repeat cannot pull the wallet's tokens out one refill at a time. A product would hold it through PositionManager or its own contract.

## Collector and wake check (`src/collector/`)

Turns pool swaps into snapshots and decides, with plain numbers and no LLM, when a vault's agents meet.

| File | Does |
|---|---|
| `logs.ts` | One log feed per chain for PoolManager `Swap` and factory `VaultCreated`: `eth_getLogs` on Unichain, Mirror Node contract logs on Hedera |
| `history.ts` | Swap history per pool in pool time: last-hour volume and volatility against the usual hour, 24-hour volatility |
| `snapshot.ts` | Builds the shared `PoolSnapshot` (same shape on both chains) and its hash (keccak256 of canonical JSON) |
| `collector.ts` | `ChainCollector`: reads the pool once (`extsload`), backfills, then rebuilds the snapshot on every swap of our pools |
| `chain.ts` | Contract reads: pool state, and each vault's range, tier, preset, `lastMoveAt` and `limit().cooldown` |
| `wake.ts` | The wake check: out of range, near the preset's wake distance, volume or volatility at 2x; cooldown, the 30-minute meeting gap, rule holds |
| `queue.ts` | Meeting queue: out of range first, one meeting per vault, at most `MEETING_CONCURRENCY` at once |
| `watcher.ts` | The wake loop (every `WAKE_INTERVAL_SECONDS`): reads every vault, checks it, queues meetings, keeps the wake log |
| `index.ts` | Settings from env and `CollectorService`, which runs all of the above |

Only our pools are watched: the pool in each chain's `*_REPLAY_POOL` line. The log filters ask the node for that pool's
`Swap` events only (topic1 = pool id), so other pools on a shared PoolManager cost nothing. `eth_getLogs` ranges are
1,000 blocks (the public Unichain Sepolia RPC limit); a range that fails is retried on the next poll without losing the
ranges read before it. Vaults come from that line's `demoVault`, `*_VAULTS`, and the factory's `VaultCreated` log (at
most `COLLECTOR_MAX_VAULTS` of those). After a start the factory's older `VaultCreated` logs, back
`COLLECTOR_VAULT_LOOKBACK_HOURS`, are scanned a few ranges per poll, so vaults created before a restart are watched again.

A snapshot needs a reference price. Unichain's is the replay record's; Hedera's comes from the running replayer's Chainlink
read, so with the replayer off Hedera pools wait and say why.

The cooldown is the vault's own: `lastMoveAt + limit().cooldown`, read from the contract on every check; the server
keeps none. Market signals inside it are not acted on, and each is written once to the wake log with the time the vault
is ready.

Meetings cost a Claude call and an HCS entry each, so only a signal or the owner calls one (DES-828):

- **No timer.** A vault in range with no signal holds by rule: no model, nothing on HCS. The wake log notes it once per
  preset interval (`ruleCheckMin`: 60, 60, 30 or 15 minutes).
- **A new vault meets once** (wake `new-vault`, DES-889): when the HCS topic is read and has no meeting of the vault,
  its first check opens a meeting, so the owner's chat has one to answer from. A vault whose log was not read does not;
  with no HCS topic configured there is no log, so each start counts as every vault's first meeting.
- **A paused council rests**: while the vault has no agent (the owner paused the council or closed the vault, `setAgent(0)`),
  the wake loop skips it, a queued meeting does not meet, and the chat answers "The council is paused. Resume it to let it
  meet." It is read on each check, so the next check after Resume (a new agent) goes on, a signal still on included.
- **30 minutes between automatic meetings** per vault (`MEETING_GAP_MS`), counted from the last meeting of any kind,
  the owner's chat included. A signal inside the gap is written once to the wake log as `deferred` and meets when the
  gap ends if it is still on. The owner's chat meets at once, gap or not; a chat meeting ("move now", not a question)
  runs outside the queue, and `ChatTurns` tells the wake loop as it starts in the vault's turn
  (`WakeLoop.meetingStarted`), so the gap counts from it too.
- **A restart keeps the gap.** The wake memory lives in the process; a restarted server rebuilds a vault's from its
  last meeting on the HCS topic (`lastMeetingOn`, a decision or a hold summary). Until the topic has been read to its
  end, a vault's first check waits (logged once), for at most 5 minutes (`LOG_WAIT_MS`), then goes ahead without it.
  At that first check a signal the last meeting woke for stays handled (a range signal only if the range has not moved
  since); any other signal on then is new and waits for the gap. A meeting that starts before the first check (the
  owner's chat right after a restart) read the pool, so what is on at that check counts as handled. With HCS off every
  vault starts with no last meeting. Two limits, each at most one meeting per vault per restart: the record keeps one
  wake reason, so after a meeting the owner called (or one woken for two signals) a signal still on is new and meets
  once the gap is over; and a signal that cleared and came back before the restart counts as the one already met on,
  so it waits until it clears again.
- **A signal wakes once.** A signal still on after the meeting that handled it does not call another; it wakes again
  after it clears and comes back, on a market shift, or when the owner asks. A vault parked out of range therefore
  holds by rule until something changes.
- **The reference is not a wake signal.** Pool price against the reference is Nyx's gate inside every meeting (the
  Hedera replayer keeps the pool within `HEDERA_REPLAY_DEADBAND`, 2% by default); the 2x volume or volatility signal
  stays.

Pool time runs at `REPLAY_SPEED` on Unichain (one pool hour every 2 minutes at 30x), so the volume and volatility windows
are pool hours; wake distance and the rule-hold note interval are the preset's, in wall minutes.

HTTP: `GET /collector` returns each chain's pools (latest snapshot, or why there is none, and how far behind the last
swap it is), the queue (running, waiting in order, next) and the latest wake log entries.

With `COUNCIL_MODEL` set, each queued vault meets on the agent council (below); unset, the server logs each meeting it
would start.

## Agent council (`src/agents/`)

Three agents meet when a vault is woken: **Lumen** (analysis) proposes ranges, **Nyx** (risk) checks them, **Kit**
(decision) picks one and acts. Every number in a meeting comes from a tool; the model (Claude) only reads, objects and
chooses, and its sentences cite numbers as `{F3}` placeholders that are filled from tool results. A sentence with a raw
number or an unknown placeholder is rejected, retried once, then replaced by a sentence written in code.

```sh
pnpm --filter @familiar/server council:demo [out-dir]   # scripted model, fake chain; writes one HTML page per scenario
```

| File | What it holds |
|---|---|
| `council.ts` | `Council.meet()` (one meeting → one decision), `Council.handleMessage()` (chat routing), shared analysis cache |
| `tools.ts` | The 16 tools; each runs through an agent's `Hand`, which refuses tools outside that agent's set and records every call |
| `math.ts` | Position math, LVR, exit time, backtest and the move score |
| `facts.ts` | Fact book (`A#` analysis, `F#` meeting, `Q#` chat), placeholder checks and rendering |
| `revert.ts` | Decodes `eth_call` revert data (every FamiliarVault, FamiliarHook and factory error, v4 `WrappedError`) into the sentence on the signature card |
| `simulate.ts` | `simulate_move` and `preview_move` against a real chain: the same move transaction (and its `previewRebalance` twin), sent with `eth_call` from the agent wallet |
| `chat.ts` | Routes a chat line: question (Kit answers), act now (opens a meeting), lower / raise tier |
| `model.ts`, `prompts.ts` | Claude client (structured JSON output), a scripted model for tests, system prompts and output schemas |
| `ports.ts` | What the council needs from other parts (collector, replayer, vault reader, executor, HCS, store) |
| `fake.ts`, `scenarios.ts`, `demo.ts`, `render.ts` | Fake chain and scripted answers for tests and the demo, plus an HTML view of a meeting |

Tools per agent (`AGENT_TOOLS` in `@familiar/shared`):

| Agent | Tools | Kind |
|---|---|---|
| Lumen | `pool_state`, `price_history`, `market_stats`, `backtest_range`, `move_economics` | read |
| Nyx | `reference_price`, `track_record`, `check_limits` | read |
| Nyx | `quote_slippage`, `preview_move`, `simulate_move` | simulate (`eth_call`, no state change) |
| Kit | `execute_move`, `request_signature`, `log_decision`, `lower_tier`, `reply` | act |

### How a meeting decides

1. **Analysis, once per pool and snapshot.** Lumen reads the pool, 7 days of hourly prices and the market stats, and
   proposes range centers (spot, 24 h TWAP, reference). Vaults on the same pool and snapshot share this analysis.
2. **Candidates.** Hold, plus one range per proposed center at the vault's width (preset or user width; the width is
   kept when moving).
3. **Score per candidate** over the scoring horizon H (24 pool hours):
   `score = expected fees − expected LVR − move cost`, where fees = volume/h × fee rate × (our L / active L) × in-range
   ratio × H, LVR = σ²/4 × L√P × in-range ratio × H, and move cost = gas + swap fee + slippage of the rebalancing swap
   (hold costs 0; a V4Quoter quote, when there is one, replaces the slippage estimate in the cost and the score). The
   vault swaps an exact input, so the slippage is the input's value minus the output's at the pool price.
   The vault value counts idle balances too, as the vault contract does. Price history ends at the snapshot's block.
   The in-range ratio comes from a rolling backtest over the price history.
4. **Nyx's gates.** A failed gate either forces **hold** or sends the move to the owner's **signature**:

   | Gate | Fails when | Effect |
   |---|---|---|
   | `reference-deviation` | pool price is more than 2% from the reference (possible manipulation) | hold |
   | `reference-missing` | no reference, unreadable, from the wrong source for the chain, or a Chainlink price older than 90 000 s (shared `referenceFreshness`) | signature |
   | `cooldown` | the vault moved within its tier's cooldown | hold |
   | `economics` | gain over hold ≤ threshold, threshold = max(2 × move cost, 0.1% of vault value) | hold (that candidate) |
   | `limits` | the move breaks the tier's width or shift limit (FamiliarLimits order) | signature |
   | `limits` (share) | our estimate of the swap's share of the vault is over the tier's share | signature, or a note only when the vault's own check passes in simulation |
   | `simulation` | the same move reverts in `eth_call`; the decoded revert is shown verbatim on the signature card | signature |

   The share is an estimate from the snapshot price; the vault values the swap at the pool price when the move runs,
   in integers rounded against the swap. Before quoting and simulating, Nyx asks the vault itself (`preview_move`, the
   vault's `previewRebalance` on the prepared move bytes) for each move whose estimated gain clears the threshold.
   When the vault refuses a swap right at the tier share, the swap is trimmed to the amount the vault's own numbers
   allow (its valuation and the limit named in its `TierShareExceeded`, which is the vault's limit now even when the
   tier changed since the state was read), one unit less, and previewed again: at most 4 previews, at most 1% trimmed,
   and the last preview left tries that 1% floor. Each try is encoded with its raw amount and USD value together. A
   trimmed swap is priced again and its limits checked again, so the quote, the gates, the candidate table and the
   decision describe the swap that is sent. A limit the vault names in any candidate's preview that differs from the
   state read is the vault's limit for the whole meeting: every candidate's limits are checked again against it. A swap further over
   the share, or blocked by another limit, is not shrunk: the simulation shows the vault's revert and the owner
   decides.

   When a later tool replaces a number (an estimate by a quote, a planned swap by the trimmed one, a limit by the
   vault's own), the record keeps both and lists the replaced ones in `superseded`. Nyx and Kit only see and may only
   cite the final numbers; a statement citing a replaced one is asked again and then written by code.

   Being out of range is not a reason to move on its own: with no candidate clearing the threshold, the vault holds.
5. **Kit chooses** among the moves within one threshold of the best gain (and hold, when Nyx objects and the best gain
   is under twice the threshold). The model's output schema only offers those options; a choice outside them holds.
   If the model is unavailable, the formula decides (the first option).
6. **Last checks.** Right before a move could go out alone, Nyx reads the reference again (the models take time; a
   Chainlink price fresh at the start can be stale by now), and a move without a passing simulation never goes out alone.
7. **Kit acts, then logs.** Kit hands the move to the executor or files a signature request with the reasons, and
   only then logs the meeting to HCS through `log_decision`, so the public log says what happened (`outcome`: held,
   handed-over, handoff-unknown, not-sent, signature-requested, signature-failed). The move transaction is prepared
   once per candidate: the vault previews those bytes, Nyx simulates them and the executor gets the same bytes, with
   a deadline (`notAfter`) at the re-checked reference price's expiry. Before each of the three, the calldata is decoded
   with the vault's ABI and must be `rebalance` with the decision's range, swap direction and amount, and no value.
   If the deadline has passed when Kit hands the move over, or the executor refuses it because it passed before
   sending, nothing is sent and the move goes to the owner's signature instead. When the executor's answer is lost,
   Kit asks it about the meeting (`handoffStatus`: accepted, refused as expired, or never seen) rather than assume
   either way; with no answer the outcome is `handoff-unknown`. The
   record keeps the reference the decision rests on (the re-check, when there was one). The HCS copy is public, so it
   never carries the owner's chat text; when Nyx and Kit read a chat message, the public copy holds code-written
   statements (Kit's from the same facts, Nyx's saying only its verdict) and their own words stay in the private meeting
   store.

Chat: only Kit answers questions, from the latest meeting's final facts (the decision's numbers first) and what
actually happened after it (sent, waiting for a signature, failed). Only a whole message that is a plain instruction acts: "Move now" / "지금 옮겨" opens a
meeting, "I might move now" or "maybe move it later" does not. Anything that reads as a question ("Why did my tier
go down?", "왜 옮겨"), a negation ("Don't move now", "옮기지 마") or a quote is answered and never changes the tier or
the range.
A failed `simulate_move` or `quote_slippage` call (RPC error, not a revert) sends the move to the owner's signature;
a failed `preview_move` leaves the swap as planned and the simulation decides.

Prices: the math works in the pool price, token1 per token0. Every price the agents read and cite, and every price in
the record (the candidates' edges on the decision card, the HCS copy) is quote per base like the replayer's reference
(`ReferencePrice`): USD per HBAR on Hedera, where the dollar token is currency0 and the pool price is 1 / that. Changes
(24h, last hour) are the base token's. USD values use the quote token.

### On the server (`live.ts`)

`COUNCIL_MODEL=claude` (needs `ANTHROPIC_API_KEY`) or `scripted` (the tests' fixed answers, no model calls) turns the
council on for the chains the executor sends on; unset, it is off. Each queued vault then meets with its tier ceiling
as the preset and its own range width, on these ports:

| Port | From |
|---|---|
| `pools` | Decimals and symbols read once per pool, fee and tick spacing from the pool line; hourly bars from the collector's swap history (about a day of pool time, only swaps up to the snapshot's block, ending when that snapshot was taken) |
| `vaults`, `simulator` | The vault contract (`chainVaultReader`), `eth_call` of the executor's `rebalance` bytes |
| `reference` | The replayer's price (`replayerReference`) |
| `costs` | 600,000 gas at the node's gas price, valued at the reference (the pools' base is the gas token) |
| `record` | The scorer's recent scored decisions |
| `act` | The executor (moves and signature requests), `HcsLog.logDecision`, `Scorer.lowerTier` for "lower my tier", replies logged (the chat route answers from the turn's own record) |
| `meetings` | The last meeting per vault, in memory |

After each meeting the runner hands the record, with the HCS ref Kit's `log_decision` got, to `scorer.observe`. A
vault on a chain the executor does not send on is passed over (logged, not met). The owner's chat goes through
`chat` (not `council.handleMessage`), so a meeting the chat opens ("move now") is scored too. One meeting per vault
runs at a time: a woken vault's meeting and one the chat opens wait for each other, and a woken meeting reads the
pool's snapshot once its turn comes. On shutdown the chat refuses new turns (503) and the HCS writer closes after the
running ones end.

### The owner's chat (`POST /chat`)

The council screen sends each chat line to the server and gets Kit's answer back as a turn (`chat-turns.ts`,
`chat-routes.ts`). On when the council is (`COUNCIL_MODEL`); 503 with the reason otherwise.

| Route | What |
|---|---|
| `POST /chat` | `{"chain","vault","text"}`: one chat line (1 to 500 characters), or `{"chain","vault","lowerTo"}`: the tier sheet's lower (0 to 3), sent as "Lower my tier to N.". Answers the turn: 200 when it is done or failed, 202 while it runs |
| `GET /chat/:id` | One turn (`chat_<uuid>`), until its `status` is not `running` |

A turn's `kind` is the server's reading of the line (`routeMessage`): `question` (Kit answers from the last meeting),
`lower-tier` (the council's `lower_tier`, then the scorer's `lowerTierForOwner`; `tier` is `{from, to}` once sent),
`raise-tier` (nothing is sent: `raise` is `{from, to}` and the owner raises it from the card with
`GET /scorer/raise` and `POST /scorer/owner-tier`) or `action` ("move now": a meeting on the pool's latest snapshot,
in the vault's turn; `meeting` names it with its HCS ref, to match the decision in `GET /hcs/vault`). `reply` is
Kit's answer, `error` the first line of a failure. With Claude and the HCS log a meeting takes minutes, so `POST`
waits up to 20 seconds and then answers 202. Lines the server does not read as an order ("Drop to Tier 1") are
questions; the screen sends its own tier commands as `lowerTo`, or as "Lower my tier to N." / "Raise my tier to N.".

Refused: 409 while the vault's last turn runs (`turn` names it), 404 for a vault the collector does not watch, 409 for
a chain the council is off on, 429 when four turns run at once, 415 for a body not sent as `application/json`. Turns live in memory (the latest 200) and keep no
owner text; the server log has the turn's id and kind, not the line.

Only the vault's owner chats. A line can lower the vault's tier or open a meeting (model calls, and a move within the
vault's own limits), so `POST /chat` takes the owner's session (below, under the executor) for the body's chain and
vault: 401 without a readable `X-Familiar-Session`, 403 when it is expired, not signed by the vault's on-chain owner,
or for another vault or chain. The session is read after the body's own checks and before the council sees anything;
the owner is read through the executor's `vaultOwner` (the factory's `isVault`, then `owner()`). A turn id is only in
the answer to its `POST` (and in a 409 to the owner), so `GET /chat/:id` takes the id as its proof. A `POST` must say
`content-type: application/json` (415 otherwise), so a page on another site cannot send one from the owner's browser:
that needs a CORS preflight the server never allows.

The line reaches a model only as quoted data. `routeMessage` (no model) picks the kind; a question is one structured
answer with no tools; a lower uses the tier parsed from the line; in a meeting the agents choose among candidates the
tools computed, and a failed check binds.

## Executor and agent wallets (`src/executor/`)

The only part of the server that holds keys and sends vault transactions. It is off unless `AGENT_WALLET_MNEMONIC` is
set, and a chain is off unless its `*_VAULT_FACTORY` is set (names in `.env.example`). A malformed value turns off what
it belongs to, with the reason in the log, and the rest of the server runs: an address that is not one, its chain; a
mnemonic that is not one, the executor.

```sh
pnpm --filter @familiar/server test:anvil     # the executor against the real contracts on anvil (needs anvil, forge)
pnpm --filter @familiar/server executor:demo status|move|sign <chain> <vault>   # one step on a testnet vault
pnpm --filter @familiar/server executor:demo register <chain> <owner>
```

**Agent wallets.** One BIP-39 mnemonic derives every owner's agent wallet at `m/44'/60'/<a>'/0/<b>`, where `a` and
`b` are two 31-bit numbers cut from HMAC-SHA256(a key derived from the seed, owner address). The wallet is the same on
both chains (one secp256k1 key), survives restarts and server moves, and needs no backup beyond the mnemonic. Nobody
can compute `(a, b)` without the seed, so nobody can pick an address that lands on another owner's wallet, and 62 bits
leave no search to run through the server's routes either; two owners share one by chance with probability about
users² / 2⁶³ (one in ten million at a million users). The wallet is:

- the vault's `agent` (in-limit moves) and the sender of owner-signed moves (`rebalanceWithSignature`);
- the agent's ERC-8004 identity: it calls `register(agentURI)` on each chain's Identity registry itself. A registration
  whose receipt was not seen is waited on, not sent again; an identity registered before (by another process, or before
  a restart) is found from the registry's `Registered` log, also for `GET /agents/:owner`. On an RPC that caps log
  ranges (both testnets' public RPCs), the block where the wallet's identity count turned positive is found first by
  reading the count at past blocks, so a registration days old costs a few dozen reads and one 1,000-block log query;
- gas only. The owner sends it gas from MetaMask when creating the vault (the web shows its address and balance from
  `GET /agents/:owner`); the server has no funding key.

Only the executor holds `AgentWallets`. The council and its model see addresses and the executor's answers, never a key;
the wallets object prints as `[AgentWallets]` and errors never echo the mnemonic. Create the mnemonic with
`node server/src/executor/new-seed.ts <file>`: it writes `AGENT_WALLET_MNEMONIC=…` to a new file (mode 600, never
overwrites) and prints nothing of it. Losing it loses every agent wallet; replacing it means `setAgent` on every vault.
One seed in the server's environment is the hackathon setup (decided 2026-12-04); a product moves the agent wallets to
a KMS or a TEE-based wallet provider, and the vault's limits still bound what a leaked key can do.

**An in-limit move** (council route `execute`): Kit hands over the `rebalance` bytes Nyx simulated. The executor checks
that the bytes are the decision's move, that the vault was made by the chain's factory (`isVault`: a contract posing as
a vault could otherwise make another owner's agent wallet pay gas) and that its agent is the owner's agent wallet. It
reads the vault at the newest block, runs the limit check itself (`limits.ts`, an integer port of `FamiliarLimits`:
tier from the contract, share = swap value ÷ vault value at the pool price, swap rounded up and vault down) and asks
the vault (`previewRebalance`) at the same block; both must pass and agree. It then simulates, checks the wallet can pay
the gas, checks the reference deadline once more and sends. The bytes' own protection is checked too, whoever encoded
them: a price window at most twice the agent's half window and a `minAmountOut` no lower than that window gives. Any
doubt refuses, and a refusal means nothing was sent.
A move over the limits is refused with the vault's reason and the council takes it to the owner's signature. Each
meeting is handed over at most once, and one move per vault is on its way at a time: until it lands, another move for
that vault (an agent move, a second answer to a signature request, an approval of another request) is refused instead
of sent to revert. A move stays on its way through RPC errors while its receipt is awaited; only a receipt, or the
node not knowing the transaction after a whole receipt wait (5 minutes), ends it, and in the second case the wallet's
next transaction takes its nonce, so the two cannot both land. A failed send counts as not sent only when the node
answered with an error, still does not show the transaction 15 seconds later, and the wallet's nonce has not moved; a
lost answer (timeout, dropped connection, gateway error) counts as sent (a second move is worse). When a move
confirms, the vault's pending signature requests it moved past show `superseded`.

**A move over the limits** (route `signature`): the executor builds the exact `MoveRequest` (a wider price window than
the agent's: ±min(width, 200) ticks) with the vault's current nonce and a 15-minute deadline (from the later of server
and block time), checks its EIP-712 digest equals the vault's `rebalanceDigest`, and stores the request. The owner signs
the typed data with `eth_signTypedData_v4`; the agent wallet sends `rebalanceWithSignature`. A request the vault moved
past (nonce or range changed) is `superseded`; one past its deadline is `expired`.

Price window and `minAmountOut` (`encode.ts`): half window = min(100, max(tick spacing, width / 2)) ticks around the
pool price; `minAmountOut` = the input at the window's worst price, less the pool fee and 1%.

| Route | |
|---|---|
| `GET /agents/:owner` | agent wallet address, gas balance and ERC-8004 registration per chain |
| `POST /agents/:owner/identity` | `{"chain"?}` with the owner's session header: registers the agent wallet (every chain when left out); only for an owner with a vault. Registering spends the agent wallet's gas, so without the header nothing is sent (401), nor with another owner's or an expired session (403) |
| `GET /signatures?chain&vault`, `GET /signatures/:id` | signature requests with the typed data to sign (open: an id alone answers nothing below) |
| `POST /signatures/:id` | `{"signature"}`: the agent wallet sends the signed move (the owner's EIP-712 signature is the check) |
| `POST /signatures/:id/reject` | with the owner's session for the request's vault: the owner says no, the request ends `rejected`, nothing is sent |
| `GET /signatures/:id/fit` | with the owner's session for the request's vault: "Shrink to fit", the largest move the same way the agent may make alone (nothing sent) |
| `POST /signatures/:id/fit` | with the owner's session for the request's vault, `{"to":{"tickLower","tickUpper"}}`: the agent sends that move as its own (`execute`, the tier's limits) |
| `GET /executions?chain&vault` | hand-offs, the executor's and the vault's checks, transaction links |

**The owner's session** (`shared/src/session.ts`, also for the chat, DES-828): right after creating a vault the owner
signs one EIP-712 `OwnerSession` (owner, chain, vault, issuedAt, expiresAt; at most 24 hours; domain `Familiar`, the
vault's chain id, the vault as `verifyingContract`), and the web sends it as `X-Familiar-Session:
base64url(JSON {owner, chain, vault, issuedAt, expiresAt, signature})` (`encodeOwnerSession`). The server recovers the
signer, checks the times and reads the vault's `owner()` on its chain after the factory's `isVault`
(`verifyOwnerSession`); a route then matches the session to its request (the path's owner for registration; for a
reject or Shrink to fit, the request's chain, vault and owner, DES-861: both answer for the owner without their
signature, and a shrunk move spends the agent wallet's gas). Without the header these routes answer 401, with a session
for another vault, chain or owner 403, and nothing reaches the executor. The session is a
bearer token for its lifetime: whoever holds the header acts as the owner on these routes until it expires. EOA
signatures only (no ERC-1271).

The routes send no CORS headers yet; the web calls them through its own server or adds them (DES-827, DES-829).

Shrink to fit stands only where the agent could move alone, so both fit routes refuse (409, nothing sent) when: the
vault moved since the request (its nonce or range; the request becomes `superseded`); the requested move was within
the tier and came to the owner for another reason, such as no fresh reference (it can only be signed or rejected); or
the pool fails the council's reference checks now (no reference from the chain's source, one that no longer counts by
the shared rule, such as a Chainlink price over 90 000 s old, or the pool more than 2% from the reference: possible
manipulation). A request answered meanwhile (signed, shrunk, rejected) or past its deadline is left as it is and
refused. Right before the shrunk move leaves, its request's deadline and when its reference stops counting are checked
again. A chain or RPC failure is a 502.

Every transaction from an agent wallet (a meeting's move, a signed move, a shrunk move) is checked against its
deadline before it is signed and again after, right before it leaves, so a deadline that passes while it is signed
still stops it.

Known limitations (testnet, DES-829): the routes do not check who is asking. `GET /signatures?chain&vault` lists a
vault's requests, ids included, to anyone; with an id, anyone can reject a request or take its shrunk move. Neither
moves money outside the tier's limits: a shrunk move is one the agent may make alone (the checks above), and a
rejection only passes the chance up. Ids are random (`sig_` and a UUID), and a move over the limits or a tier raise
still needs the owner's own signature or `setTier` transaction.
Records live in memory: a restart forgets them, and the vault's nonce, cooldown and deadlines keep a forgotten
hand-off or approval from turning into a second move.

**Testnet scenes** (DES-826 feature test). `src/executor/demo-owner.ts` plays the owner: run through
`scripts/with-key.mjs` with the seed file, it signs with the injected deployer key and brings a vault the deployer owns
to where the executor can move it (the tier, the owner's agent wallet as `agent`, gas in that wallet), each step only
while still needed, with gas limits from the RPC's estimate (on Hedera that includes creating the agent wallet's
account). `src/executor/demo.ts` then runs one executor step per call from the agent wallet: `status`, `move` (an
in-limit move routed to execute), `sign` (a signature request) and `register` (ERC-8004). Both take the server's
settings and read the seed only through `--env-file`.

## HCS decision log (`src/hcs/`)

Every council decision and every tier change goes to one Hedera Consensus Service topic on Hedera testnet, for both
chains. Anyone can read the topic from the Mirror Node and recompute the scores that moved a vault's tier.

- **Entry format** (`@familiar/shared` `hcs.ts`, tag `familiar/1`): one JSON document per entry, header first
  (`p`, `kind`, `id`, `chain`, `vault`) so the first chunk on HashScan says what it is.
  - `decision`: a meeting that moved, or tried to: the council's public meeting record in full: the snapshot hash it
    was decided on, the three agents' statements and reasons, every tool call and fact, the decision (action, route,
    tier, wake) and the outcome. The owner's chat text is never in it (`userMessage` is null).
  - `hold`: a meeting that kept the range, in one message: wake, start and decision time, tier, preset, the range,
    the snapshot hash, Nyx's verdict, the gates that blocked a move, and Kit's reason (cut to fit, ending in `…`).
    Holds are never scored, so nothing is recomputed from them. Entries from before DES-828 have holds as `decision`.
  - `tier-change`: from, to, `by` (`scorer` or `owner`), a reason written by code, the meeting ids the scorer based it
    on, and the transaction hash when there is one.
- **On the wire** (`codec.ts`): a `decision` (about 32 KB of JSON) goes out as its readable header line plus `action`,
  `outcome` and `"z":"br64"`, a newline, then the entry's JSON brotli-compressed in base64: 5 to 7 chunks instead of
  about 32, every one printable text. `hold` and `tier-change` stay plain JSON. The reader takes both, so entries
  written before stay readable (plain JSON has no newline), and skips a compressed entry whose body does not unpack or
  does not match its header (its kind, id, chain, vault, action and outcome: HashScan shows only the header). The
  reader stops unpacking past 256 KiB of JSON (`MAX_JSON_BYTES`), so the log refuses a larger entry before sending
  anything. A hold summary is always one message: Kit's reason is cut to fit, and a record whose ids leave no room even
  for an empty reason is refused.
- **Chunks:** HCS takes 1024 bytes per message. A longer entry goes out with the Hedera SDK's own chunking
  (`TopicMessageSubmitTransaction.setMaxChunks`, one transaction per chunk, each with the first transaction id, its
  number and the total); the cap is 64. Hedera Agent Kit's `submit_topic_message_tool` keeps the SDK default of 20
  chunks and returns only the first chunk's receipt, so the log uses the SDK directly.
- **Writing** (`log.ts`, `sdk.ts`): `HcsLog` implements the council's `logDecision` and the `TierChangeLog` port. Entries
  go out one at a time; the ref is `<topicId>@<lowest sequence>-<highest>` (chunks can reach consensus out of order, so
  the first transaction id is what names an entry exactly). The topic's submit key is our account's key and
  it has no admin key, so only we can write and nobody can delete it.
- **Reading** (`mirror.ts`): `MirrorTopicReader` pages through `GET /api/v1/topics/{id}/messages`, keeps only messages
  our account paid for, joins chunks that share a first transaction id in number order, and skips anything that is not
  a Familiar entry. A chunk set still missing a part waits for the next read, and is dropped once the topic is 1000
  messages past its first chunk (a write that failed half way). `vault(chain, vault)` returns a vault's
  decisions, hold summaries and tier changes: the scorecard's data. The server reads the topic every `HCS_POLL_SECONDS`
  and serves `GET /hcs` (status) and `GET /hcs/vault?chain=&vault=`. There a hold whose full record this server still
  keeps (the last 500 in memory, `HcsLog.heldRecord`) is served among `decisions`, in its place on the topic and marked
  `onTopic: "hold summary"`, so the meeting screen shows it in full; the other holds (older ones, or all of them after
  a restart) are served as summaries in `holds`, each in one place only, and the meeting screen shows them as short
  "Range held" rows. Reading needs `HEDERA_TOPIC_ID` and `HEDERA_ACCOUNT_ID`; a
  malformed setting (or a non-testnet `HEDERA_MIRROR_NODE_URL`) turns HCS off with the reason and leaves the rest of the
  server running.
- **Scripts:** `create-topic.ts` (once, with the key through `scripts/with-key.mjs`), `pnpm hcs:demo` (council demo
  meetings written to an in-memory topic and read back; `--live` writes to the real topic), `pnpm hcs:read` (prints the
  joined entries).

## Scorer and the Tier ladder (`src/scorer/`)

Scores every executed move against "had we held" and moves the vault's Tier (0–3, `FamiliarVault.tier`) by results,
up to the ceiling the owner chose. It is off unless `SCORER_PRIVATE_KEY` is set; that key must be the `scorer` the vault
factory was deployed with (DeployFamiliar's `SCORER_ADDRESS`), and the same key writes the ERC-8004 results (DES-831).

```sh
pnpm --filter @familiar/server test:anvil     # includes the whole ladder on anvil, in both token orders
node --test src/scorer/anvil-base1.e2e.ts     # from server/: the ladder with the base as currency1 (the Hedera pool's order)
```

- **When:** a move is scored `SCORER_UNICHAIN_MINUTES` (default 8, four pool hours of the 30x replay) or
  `SCORER_HEDERA_MINUTES` (default 30) after its block, once the collector has read the pool's swaps that far. A hold is
  recorded and never scored; a move that never ran (signature refused, expired, refused) is not scored.
- **How:** the position the move left and the position it replaced are run through the same model over the prices
  that actually passed (`model.ts`): the end value at the last price plus fees (volume in range × fee rate × our share
  of the active liquidity). The held side includes the fees it had earned and not collected (read from PoolManager
  storage as v4's StateLibrary does, `fees.ts`): the vault's own `totalValue` leaves them out, and the move collected
  them. Gas is left out (the agent wallet pays it).
- **Ladder** (`ladder.ts`), per vault: 4 of the last 5 moves scored since the last tier change beat holding → one step
  up, never above the ceiling. Any move more than 1% worse than holding → one step down at once, and the owner is told
  in chat. Both go through `setTierByScore`.
- **The owner decides.** Lowering in chat is immediate: the scorer key sends `lowerTierForOwner` (the contract lets it
  only lower). Raising is the owner's own `setTier` (`GET /scorer/raise` gives the transaction, the web's signature card
  sends it, `POST /scorer/owner-tier` reports the hash). Every change is on the vault (`tier`, `tierSource`) and in the
  HCS log (`tier-change`, `by` scorer or owner); the owner's chat words never reach the log.
- **Agent results** (ERC-8004, not used for the tier): three entries per scored move on the owner's agent wallet
  identity, `tag1` Kit, Lumen or Nyx and `tag2` the vault, integer values with 6 decimals. Kit = the vault's result;
  Lumen = 1 − |forecast − actual time in range|; Nyx = what was done − the plan it opposed or cut, and the vault's
  result when it let the plan through.

| Route | |
|---|---|
| `GET /scorer` | decisions waiting, pending and scored; the chains served |
| `GET /scorer/vault?chain&vault` | the ladder: tier, ceiling, count toward the next step, every score and tier change |
| `GET /scorer/raise?chain&vault&tier` | the `setTier` transaction the owner signs |
| `POST /scorer/owner-tier` | `{"chain","vault","txHash"}`: logs a tier change the owner sent (only one newer than the scorer's last look) |

Hackathon limits: one scorer key writes tiers and ERC-8004 results on both chains (one send lane per chain keeps its
nonces apart); scores, progress and records live in memory. A restart rebuilds them from what is public, once the HCS
topic is read: each decision and hold from the topic, each agent result from the scorer's own ERC-8004 `NewFeedback`
entries (its `feedbackURI` names the HCS message), each move's transaction from the vault's `Rebalanced` events (a
move belongs to the latest decision with its ranges before it, a decision with results on chain first; a move found
this way is checked again against decisions made after the restart), and each tier change from the topic. The count toward
the next step goes on where it was, and the last logged tier is the one the scorer knew, so a change the owner made
while the server was down is found and logged. A move not due yet waits again and is scored when due; one without a
transaction yet waits for one as long as a live decision would. A move already due with no result on chain (reputation
off, or a write that failed) is shown as not scored and is not scored again, since its tier step may have been taken.
A tier step still owed when the server stopped (its write kept failing) is not sent after the restart: the vault stays
at its tier until a later scored move steps it.
What is not public stays empty and is marked "restored from the chain record": a score's USD breakdown, the in-range
share behind Lumen's accuracy, and Nyx's objection to a hold that was not scored yet. The restore reads 5 days back, so
older moves drop out of the count. The council hands decisions over with `scorer.observe` once it is connected
to the server.
