# @familiar/sol-agent

The Solana council (DES-965): Lumen, Nyx and Kit meet over one vault. They decide each job on its own (LP move,
rebalance, paper hedge, LST) under that job's Tier. Inside the Tier the agent key sends the program instruction.
Over it, the owner gets a signature request. Each meeting and each Tier change is logged as a Memo transaction.

```
pnpm -C sol/agent test             # unit tests on in-memory fakes and sol/data's recorded CoinGecko answers
pnpm -C sol/agent test:validator   # local solana-test-validators (Memo: ports 8931/8932/9931/8031/8300-8330):
                                   # two meetings, one Tier up, one Tier down, every Memo read back from the chain;
                                   # (vault: 8971/8972/9971/8071/8340-8370) the council on a real familiar_vault,
                                   # a move without a swap (close -> open only) and one past the shift to the owner
pnpm -C sol/agent dev              # HTTP API on 127.0.0.1:3431 (settings: SOL_AGENT_* in the root env example)
```

## Pools: SOL/USDC and JUP/USDC

One agent runs vaults on each of our devnet pools (DES-991): SOL/USDC and, once sol/devnet has its record, JUP/USDC.
A vault's pool picks its profile (`src/pairs.ts`): the base token's CoinGecko id (reference price, perps, outside
signals), both tokens' decimals (the tick grid: JUP/USDC is 6/6, SOL/USDC 9/6) and the mainnet pool of the same
Whirlpool model the scoring tools read (Orca `Czfq…44zE` for SOL, Orca `4Ui9…3szP` for JUP).

- Field names that say "sol" (`lpSol`, `idleSol`, `targetSolShare`, `deltaSol`, `mints.sol`) mean the base token.
  `VaultView.pair` (and a fact's `token`) name it for the screens.
- Only SOL has a liquid staking token, so a JUP vault's LST job holds and says why; its stake pool is not read.
- The mainnet JUP/USDC pool is thin (about $34k of liquidity). When its candles fall short, the scoring tools fail and
  the meeting holds every job, saying which tool could not be read.
- A vault wakes on its own coin's outside signals: one watch loop per base token, each reading its coin's samples file.
- Deposits are valued in the vault's base token at our pool's price. In a JUP vault, stray lamports swept out with a
  withdrawal take nothing off the deposit: the vault's value never counted them.

## How a meeting runs

1. Read the vault. Take in newly scored results: a job's Tier drops one step at once after a loss over 1%, and goes
   up when 4 of its last 5 results beat that job's baseline, never above the owner's cap. Drops are sent here, so this
   meeting already acts under them. Raises go out only when the safety checks pass, at the end of the meeting (after
   the actions) and only once that job's wait has passed: the program (DES-961) starts the new Tier's wait with a
   raise. A raise that would hit a running wait is retried by the next meeting from the same results, right after
   its checks pass if the wait is over by then (so a job that acts in every meeting still rises; its action then
   waits). An owner's change restarts that job's count.
2. Safety: sol/data's token check (DES-969) on every token the vault holds. It reads each mint account from the chain
   (who can mint or freeze it, risky Token-2022 extensions) and takes CoinGecko's info as a second opinion. A known
   issuer's authority (Circle on USDC, the stake pool on JitoSOL) passes only while it stays as expected. A devnet
   test token is checked on devnet and as the mainnet token it stands for. Anything that blocks, or a check that
   cannot run, blocks every job. Also checks that the CoinGecko reference is at most 120 s old and the pool within 2%
   of it (else the on-chain jobs hold).
3. Tools fill a facts table. Agents cite facts as `{F3}` and never write digits, except a time window a fact's label
   names ("24-hour fees" from `Hold: fees, 24 h`). An answer that breaks this is asked once more, told why, and falls
   back to cautious rules if it breaks it again; each rejection is logged with its reason. Every fact keeps its source, provider and fetch time for the screen's tags. The outside signals
   come judged from sol/data (below); one that is on makes Nyx more careful and sends the hedge to its tier cap, and
   never raises a limit.
4. Formula gates per job. LP: gain over keeping the range must beat max(2 × cost, 0.1% of value) (the move, below).
   Rebalance
   (DES-966): when the vault is off its target SOL share, a swap in the same pool only when its gain over not swapping
   beats 2 × its cost; the held card says why (gain too small, no idle token to swap, at target). Nyx reviews each
   active job; on a close call her objection adds "hold". Kit picks.
5. The executor reads the vault again, checks the Tier limit, simulates and sends with the agent key. Otherwise it
   files a signature request with the owner's unsigned transaction. A running wait (CooldownActive) is a waiting
   card, not a request. The hedge is paper only: nothing is sent.

## LP moves without a swap

The council moves the LP range without swapping (DES-965): close the position, then open the same width with the
tokens it returned. While the price is inside the range those tokens fill it as it is, so there is no move and the
LP job holds with that reason. Once the price leaves the range the position is all SOL (below) or all USDC (above),
and the one candidate is the same-width range on the aligned ticks right next to the price on that side, the range
those tokens fill whole. It is scored as that exact range (the adapter keeps the ticks), with the liquidity they make
there at 99.5% (the adapter's margin for the price moving between prepare and send; the rest stays idle), and costs
only the network fee. The old rule swapped back to the target mix on every move, about half the vault, so in the
mainnet replay (DES-985) every move was over the LP tier and waited for the owner. Lumen's list of re-centered
ranges no longer filters it: it is the one range the tokens fill, not a pick.

The range sits right next to the price, with no gap. The adapter asks for none of the other token, so a price that
crosses into the new range before the transaction lands fails it: nothing is lost and the next meeting tries again. A
one-spacing gap would avoid that, but a range opened away from the price earns less, so the move comes later, often
after the price has run past the shift limit: in the replay's windows it left 229 moves waiting for the owner in one
window and cut the council's total by about $230.

Less than a tick spacing outside the range, the range next to the price is the range itself, so there is no move
until the price is a spacing out. A move the adapter cannot build (its tokens would put nothing into the new range)
is held, with nothing sent, and the next meeting looks again. A move without a swap leaves the vault's ratio as it was,
so the rebalancing job's swap still goes ahead in the same meeting; only a move that swapped re-centers it.

Above the range the position is all USDC, and its share of the vault's USDC is read from `holdings.lpUsdc` when the
reader gives it (the chain adapter); otherwise all the USDC counts as the position's.

On chain, the move is sol/program's `move_range` with `swap: false` (DES-961): close_position -> open_position in one
transaction, 99.5% of the liquidity the tokens make, the rest idle. The local validator test checks there is no swap
instruction anywhere in the agent's or the owner's transaction, and that the vault's USDC is what it was.

The program measures a move's tier share by its swap, which is now 0, so the limit that holds a move without a swap
is how far it shifts the range: at most 1/2/4 range widths at LP Tier 1/2/3 (the program's `LP_SHIFT_MULTIPLE`). The
agent checks the same against the vault it reads just before simulating; further goes to the owner, still without a
swap, and the request carries `shift: { widths, allowed }` (its `sizeUsd` is the swap, 0). The decision and the facts
carry the LP value moved (`movedUsd`) and the shift (`shiftWidths`) as a record. The rebalancing job still swaps on
its own, against its own tier. The result scorer reopens the same tokens: what does not fit stays idle.

## Leaving the pool and coming back

When no range earns more fees than its LVR, a range that stays in the pool only loses to the market (the mainnet
replay, DES-991: on JUP/USDC the first range kept losing to its LVR, about $498 behind holding over the window). So the
LP job has one more candidate, leaving: `close_range` closes the position and its tokens stay idle in the vault. It
earns no fees, pays no LVR and costs the network fee; its gain over keeping the range is the range's loss it avoids.
It is only offered when no range (keeping it included) earns more fees than its LVR, and only where the program says
whether its position is open (`positionOpen`; a program without `close_range` never reports it, so no exit is offered
there). Leaving must gain more than twice the bar a move clears (twice its cost, at least 0.1% of the vault): it pays
one margin to go out and another to come back. Its facts carry the LP value it closes.

While out (`positionOpen: false`; the vault keeps its last range), the LP job weighs staying out (no fees, no LVR, no
cost) against coming back: the same width centered on the price (sol/data's "Center on price" range), opened from
idle without a swap. Coming back must gain more than one bar over staying out, so the way out is wider than the way
back and a vault does not go in and out on noise (in the SOL/USDC replay a single bar let the vault leave on a 24 h
loss 8% past its bar and stay out for the rest of the month, $24.65 behind staying in; with two it stays in, and the
JUP/USDC exits are unchanged). The agent reopens alone within the program's shift limit from the last range (1/2/4
widths at LP Tier 1/2/3), as the adapter does: the value it took out on the close plus the tier's share of idle
(10/25/50%, less 5%), at the smaller liquidity those tokens make at the price ±0.1%, times 0.999 (or, where that band
would halve it, the liquidity at the price times 0.995). Past the limit, at Tier 0, or at the goal limit, the owner
signs and reopens from all of idle (97%). The owner's close, open, withdrawal or settings change clears the move
budget (a swap or a stake does not).

The agent closes alone at LP Tier 1 and up, after the LP wait, with the reference price within 2%; closing does not
restart the wait. At the goal limit (below) closing still goes ahead with the agent key, since it is the step that
protects the vault; coming back goes to the owner like any move. While out, the idle SOL is not staked: it is what
coming back puts in. The paper hedge follows the LP's SOL after a close as after a move. A close collects the
position's fees into the vault's fee total, as a move does. The result scorer scores a close against keeping the range
(the tokens idle at the end price, less the fee) and coming back against staying out (the position that reopened, the
rest idle).

## Goal against just holding

The vault page's "vs. just holding" (`goal.vsHold` in `GET /vaults/:v`) is the vault's change since its first meeting
less the start SOL share × the price change, as at the end of the Track record's value series. The chain's deposits
and withdrawals are taken out of it (the vault's change is chained around each flow, each valued at the read nearest to
it and weighted by the share of its stretch it was in the vault), so they are no gain or loss. The Track record takes them out the same way (DES-1029), so this is its figure too. It stops at the last vault read the flow reader is complete through, since a later read may hold a flow not
read yet, and leaves out a read within a minute of a flow. It is not known, and the page gets `null` (shown as "—")
rather than the adapter's fixed 0, before a second point, before the flows are read (or past the reader's cap), or with a flow it cannot value or place;
a meeting says so when it is not for lack of history. A demo vault keeps its scripted figure.

The limit (`goal.maxBehindHold`) is the owner's (DES-1000). The program keeps no goal, and storing one there would
mean deploying it again, so the goal picked in the new-vault flow is saved with the agent, in the state file
(`store.goals`): `POST /vaults/:v/goal` with `{ maxBehindHold: -0.01 | -0.03 | -0.05, move: "normal" | "calm",
end: "any" | "base" | "usd" }`, the flow's choices and nothing else. Like the agent's other writes it takes the admin
token; the owner's check is the web's: its proxy passes a write only when the vault's owner signed it in their wallet
(sol/web `lib/owner-check.ts`), no transaction, no fee. The proxy does not take this path yet: the new-vault flow's
call and the proxy's path list are the web's part of DES-1000. Every read of the vault (the council's, the goal
watch's, the page's) then carries the owner's limit (`OwnerGoals`); a vault with none keeps the adapter's −3%.
`GET /vaults/:v` says which in `goal.source` (`owner` or `default`) and gives the saved choice in `goal.chosen`. The
owner's signature is good once, so a save waits on nothing that can fail: a meeting reads the limit once, at its
start, so a goal saved while one runs (a new vault's first meeting starts within a minute of it) holds from the next
meeting; a failed chain read only leaves the answer's `vsHold` null. Goals are the owners' settings, not records: a
state file rejected for its records or its format still gives them back on the same chain and program
(`StatePart.keep`), and an entry that is not one of the flow's choices is left out. Only the limit changes what the
council does: `move` and `end` are kept and shown back, not used yet. As on the ETH
version, the goal only makes the council more careful (`src/goal.ts`):

- From 80% of the limit Nyx warns, and the meeting's facts carry the figure and the limit.
- At the limit every on-chain move (range move, rebalancing swap, staking) goes to the owner as a signature request
  ("GoalLimit") instead of going alone, and no Tier is raised (the results wait for a meeting under the limit). A job
  in its wait is still a waiting card. An unstake back to SOL and the paper hedge go on. The pool off the reference
  still holds instead.
- Each minute the agent measures every vault (`src/goal-watch.ts`); crossing 80% or the limit wakes a meeting
  ("goal"), once per crossing, again only after the loss has dropped back. A crossing whose meeting failed or found one
  running is tried again the next minute.

## Asking the council

The vault page's chat (DES-1010, `src/chat.ts`): the owner asks a question, `POST /vaults/:v/ask` with `{ text }` (1 to
500 characters), and Kit answers in the same response, inside the web proxy's 60-second write wait: the answer has
45 seconds, each model call is bounded by what is left with no SDK retry (Kit at low effort, 2,000 tokens), and a
second try runs only with 10 seconds left. The answer reads only what Kit is shown: the last meeting's facts under
their own ids, then the vault now (`Now: pool price`, `Now: vault value`, the range, vs. just holding, the goal limit,
minutes since the meeting; a figure that is not a number is left out), the meeting's decisions and Kit's statement
then as written (its citations, which the table keeps), and the last three turns of the chat. Numbers work as in a
meeting: cited as `{ID}`, never written, so an answer cannot state a figure the agent did not read; a number in the
owner's question or the chat so far is theirs, not a fact, and is not repeated. An answer that does not check out is
asked again once, then the turn is `failed` with a fixed sentence (as is a model that does not answer, or a vault
reading the table cannot take). Everything the owner wrote reaches the model as a JSON string, so no line in a
question reads as part of the message. Before the first meeting Kit answers from the vault now and says no meeting has
run; when the vault cannot be read it answers from the last meeting.

A question is read-only: Kit's answer never trades, moves a range, changes a tier or wakes a meeting. Asked to act, Kit
says it cannot from the chat and that the council acts in its meetings and asks for the owner's signature. Only a
whole line that is a plain instruction acts (sorted without a model by `routeMessage`, DES-1014; see below). Like the goal, the write
takes the admin token and the web's proxy passes it only when the vault's owner signed it in their wallet. One
question at a time per vault (409 while one is answered), at most five a minute per vault (429 with `retryAfterSec`;
the count is in memory). `GET /vaults/:v/chat` gives the turns oldest first (`ChatTurn`: question, answer, the labels
of the facts it cites, the meeting it read, the model); each vault keeps its last 50 in the state file. A state file
rejected for its records drops the chat with them: it cites those meetings. A turn the state file holds in another
shape (a hand edit) is left out.

"Move it now" (DES-1011): `{ text, move: true }` calls a meeting for the vault, the one a wake runs (`reason:
"owner"`, detail "The owner asked in the chat to move now"), so it acts only within the vault's tiers, checks and
goal. A meeting takes minutes with Claude, longer than the web waits, so the response is 202 with the turn
`running`; the page asks `GET /vaults/:v/chat/:id` until it is `answered`, with its `meetingId`, Kit's statement from
that meeting and then what came of each job in words ("LP range: move the range, done on chain"; Kit speaks before the
executor acts, so only this says whether a move ran, failed or waits for the owner's signature, which the answer then
asks for), or `failed` (the meeting did not run, a woken one got there first, or it did not end within ten minutes:
the chat then takes lines again while the council's own lock still holds the meeting; if that meeting ends after all,
the turn turns `answered` with what it did). While it runs every other line
for the vault gets 409 with the running turn's id in `turn`; a move while a woken meeting runs gets 409 too (a
question still goes: it only reads). `move: false` is a question. A turn still `running` when the agent stops reads
back `failed`, telling the owner to check the meetings list and the vault first: the meeting may have acted before it
stopped. Turns kept before DES-1011 have no `kind` and read back as questions. A typed "Move now." is the same move.

The owner's @ (DES-1013): `{ text, to: "lumen" | "nyx" | "kit" }` asks that agent (Kit when `to` is absent), and the
turn's `agent` says who answered. Lumen answers as the analyst, from its own reading and proposals in the last meeting;
Nyx as the risk checker, from its verdicts and that meeting's safety checks; each says Kit's decisions are Kit's. The
rules are Kit's (the facts table, `{ID}` citations, read-only, the owner's numbers not repeated), with each agent's own
model (the one it uses in meetings, `DEFAULT_MODELS`). `to` names a question's answerer only: a move, a tier or a
goal line goes its own way whoever is named. Any other `to` is 400. What the asked agent is shown of its own lines and of the checks (with
why each failed) has its standalone figures replaced ("[a figure]"): a figure it copies would be refused, so it cites
the table instead, and an answer that writes the mark itself is refused and asked again. A failed answer says who
could not answer. The turn keeps `agent` (who answered) and `to` (who was named, or null). The web takes the @name out
of the line and sends it as `to`: left in, "@nyx lower the LP tier" would be read as a question.

Tier and goal lines (DES-1012) answer in fixed words (`model: "rules"`), never a model's:
- Lower ("Lower the hedge tier to 1", "헤지 단계 내려", or the tier sheet's `{ text, lower: { job, tier } }`): sent at
  once with the agent's key, as the program allows the agent at any time, and the turn carries `lower: { job, from,
  to, tx }`. It holds the vault like a meeting (409 while one runs; a meeting woken meanwhile waits for it, up to two
  minutes, then runs) and reads the vault again inside, so it is measured against the chain's tier (one step down is
  from that tier). Changes made outside a meeting since the last one (the owner's wallet, a lost set_tier that landed)
  are recorded first, as a meeting would. Recorded in the tier history as the owner's (`by: "owner"`, "The owner
  lowered it in the chat") with its own Memo, and it restarts that job's count. A target at or above the tier sends
  nothing and says a raise is a card. A send whose answer was lost says so and is waited for through reads for two
  minutes (its blockhash's life): a lower of that job meanwhile is not sent (and says so), and whichever read sees it land (a
  meeting's or a lower's) records it as the owner's with its Memo. "One step" asked next then says the earlier lower
  went through instead of stepping twice (once, within 15 minutes of the landing; any later change of that tier
  clears it). Past 40 s (under the web's 60 s wait) the turn says it is still going,
  and becomes what it did when it ends. A digit joined to a citation by anything but a space ("{F1}24 hours", "{F1}.24", "{F1}/24") is refused like any other.
  `move` and `lower` together are 400.
- Raise ("Raise the LP tier to 3"): never sent by the agent. A signature request for the owner's own set_tier (the
  executor's `requestOwnerTier`, DES-1014), `raise: { job, from, to, signatureId }`; the page shows it like any other, under no meeting.
- Goal ("Be careful", "Stack SOL"): a proposal for the goal card, `goal: { proposal, current }`, one step more careful
  and/or a new end token; nothing is saved until the owner applies it (`POST /vaults/:v/goal`).
- A tier line that names no job is asked back ("Which job's tier?"). Questions about tiers ("Why did my LP tier go
  down?") are questions.

The chat is as public as the rest of the vault page: `GET /vaults/:v/chat` takes no token, like the meetings and the
signature requests, so anyone who opens the vault page reads the owner's questions with the answers (the web's
read-only "watch a vault" needs no wallet). Only asking is the owner's. The page says so under the input; a question
is no place for anything private.

## Outside signals

sol/data (DES-970) judges the base token's perp open interest (±20% within an hour), funding (3× its average, with floors so
near-zero funding is no multiple) and the pool's volatility (2× the day's). CoinGecko keeps no history, so sol/data's
collector (`pnpm -C sol/data sample`) writes samples to a file (`SOL_SIGNALS_SAMPLES`, default
`~/.familiar/sol-data/derivatives-samples.jsonl`; another coin's samples sit beside it as
`derivatives-samples-<coinId>.jsonl`); the agent reads those files and never writes them. A value without
enough history is null and counts as no signal.

With live data a watch loop checks every `SOL_AGENT_WATCH_MINUTES` (default 5; 0 = off; the VM sets 60 so a Demo CoinGecko key lasts the month, DES-1072). When a signal goes off it
holds a meeting for every vault on that coin, woken by "outside" with the first signal's words and the meeting record listing all
of them. The same signal wakes again only after an hour, or at once if it went off and came back. A meeting uses the
loop's reading while it is under 10 minutes old (or twice the watch interval, when that is longer) and checks itself otherwise; a wake that check decides goes to the
loop, which meets every vault on it at its next tick. The loop does not check while there is no vault to wake. The
vault page's `GET /vaults/:v/signals` never checks: it shows the latest reading with its time, or 503 before the first.

## Regular meetings

Besides signals and requests, every vault meets at least every `SOL_AGENT_MEETING_EVERY_MINUTES` (default 60; 0 =
off), woken by "scheduled" (or "new-vault" for its first). The time counts from the vault's last meeting of any kind,
so a signal meeting puts the next regular one off. A vault whose meeting throws is tried again one interval later,
not at every check. In chain mode the schedule starts after the first vault list.

## State across restarts

With `SOL_AGENT_STATE_DIR` set, `state.json` in that folder keeps the meetings, signature requests, tier changes,
scored results, the Memo log and its next number, the fee totals, the executor's keys, whether the rehearsal's forced
choice is spent, and with the demo program its in-memory vault. It is written after each
meeting, each signature answer and fresh owner transaction, before each Memo is sent (so a crash mid-send never
reuses its number), within a minute of anything else and on shutdown; through a temporary file and a rename.

At start it is read back only if every meeting and tier change still hashes to the hash in its Memo and it is for the
same cluster and vault program (demo or chain). Otherwise it is moved aside (`state.json.rejected-<time>`) and the
agent starts empty, keeping only the Memo log's next number so no memo repeats a number already on chain, and, when
the file is for the same cluster and program, the owners' goals. A file that
checks out but cannot be read into the agent (a hand edit) is moved aside and the start fails once; the next start is
empty. Unset, the agent keeps everything in memory and a restart starts empty. The compose file sets `/data/state` on
the `sol_agent_state` volume. The file keeps every record; at hourly meetings it grows by about 2 MB a week per vault.

## Memo confirmation

A Memo is sent over HTTP and its confirmation is polled (getSignatureStatuses), with no websocket: a bad frame on
devnet's websocket once threw inside the subscription and took the agent down. A memo that was sent but whose
confirmation could not be read keeps its signature with `unconfirmed: true` on the meeting's `memo` and is never sent
again; one the RPC refused (the preflight failed, say the fee payer is empty), that failed on chain or expired unseen
has no signature. Either way the meeting stays recorded.

## Scored results

`results.ts` scores each executed LP move, rebalancing swap and stake once its window (`SOL_AGENT_SCORE_HOURS`,
default 24) has passed, from sol/data's raw functions: the mainnet price path, the pool math and the JitoSOL ratio.
A move is scored against keeping the old range (end value plus in-range fees at the mainnet pool's 0.04%, minus the
cost); leaving the pool against keeping the range, and coming back against staying out; a swap against not swapping; a stake against plain SOL. The vault's devnet prices move by the mainnet path's
ratio. Scores are kept, so a result never changes. Actions are scored in order: while one action's data does not
reach the end of its window yet, the later ones wait too, so none is skipped. The paper hedge and unstaking are not
scored.

## Rehearsal: a forced choice

On devnet a range move rarely clears its bar, so a rehearsal would never reach the owner's signature.
`SOL_AGENT_FORCE_ACTION=range_move` (unset by default; never set it in production) makes the next meeting of the
rehearsal vault (`SOL_AGENT_FORCE_VAULT`, needed with `SOL_AGENT_PROGRAM=chain`) that can move the range choose a
move instead of the formula, once: the range re-centered on the price with a swap (the move before DES-965's rule,
offered for rehearsals only, so a swap over the LP tier still reaches the owner's signature while the price is in
range), or, without one, the move that gains the most over keeping the range, bar or no bar. Only the
choosing is forced: the formula's bar, Lumen's proposal, Nyx's verdict and Kit's pick are overridden for that move.
Nyx's reference check (the pool off CoinGecko), the LP tier and its limit, the cooldown and the owner's signature all
apply as usual, so a move over the tier still becomes a signature request.

- In the API, the decision carries `forced: true` and `forcedReason: "forced (rehearsal)"`, and so do the meeting
  list's line, the fact table's marked row (`forced: true`), Kit's line in the transcript, the owner's signature
  request, the public Memo line (`lp move_range forced …`) and the Track record's range entry (an owner-signed move
  too). The web shows the tag (DES-971).
- It is never scored, so it moves no tier.
- A meeting that cannot make it (no range yet, no other candidate, the pool off CoinGecko, the LP cooldown, an error)
  leaves it for the next one. Once it was tried (sent, sent to the owner or failed) it is spent. With the state file
  it stays spent across restarts for the same action and vault; to force the same vault again, stop the agent and
  remove `parts.force` from `state.json`.

## Track record

`GET /vaults/:v/record` carries `ledger` (`src/ledger.ts`): the Track record's history, worked out from the vault
snapshot each meeting keeps and the vault's last read, with no tool call. Each field is null until there is enough
history, and carries its own source and provider (the screen's Devnet, Mainnet data, Paper or Demo tag):

- `series`: the vault's value and our pool's price, on straight lines between snapshots, against just holding the
  first snapshot's SOL/USDC mix.
- `breakdown`: the gap to just holding, split into fees earned, JitoSOL yield, scored rebalancing swaps (cost
  included, spread over the window they were scored on), the LP moves' and unstakes' cost estimates, and what is left: `lvr` when it is a loss (the LP's loss to
  arbitrage and what the snapshots cannot tell apart, never above 0), `other` when it came out as a gain (price noise
  over a short stretch, the devnet pool against the mainnet path, a deposit; never below 0). The six parts add up to
  the series' end.
- `lvr`: per UTC day, the kept range's expected 24 h LVR (move_economics; the range moved to, when the meeting moved
  it) against the day's left-over loss (0 on a day that came out as a gain).
- `range`: the last week of our pool's price, each range with the Memo of the meeting that moved it (an owner-signed
  move shows when it was seen, without one), the LP moves that failed or Nyx held, and the paper short.
- `hedgePnl` and `hedge`: the paper short's price and funding P&L per day (no trading cost is modelled), and the
  swing and largest drop it took off the vault's value.
- `agents`: null. Lumen's and Nyx's calls have no scored result to check against yet.

A meeting blocked by a tool outage or the token check changes nothing, so the short and expected LVR before it carry
on. The owner's deposits and withdrawals are taken out of the values (DES-1029): the series is the start value grown by
the vault's own return, chained around each flow as for the goal above, and it stops where the flow reader is complete
through; fees, yield and costs are counted at that flow-free size. A flow it cannot value still shows as a jump that
lands in `lvr` or `other`. The fee total restarts with the agent
unless `SOL_AGENT_STATE_DIR` keeps it, and a
hedge re-size the owner signs between meetings shows from the next meeting on.

## Mainnet replay

`pnpm -C sol/agent replay` (`scripts/replay.ts`, `src/replay/`) runs the council on the mainnet Orca SOL/USDC pool and
compares it with holding and with a fixed-range LP. Same start for all: $1,000 at 50% SOL, the demo vault's range
around the start price (−4.3%/+4.7%). Nothing is sent to any chain.

- Data: 60 days of the pool's 15-minute candles (the first 30 are the tools' lookback, the last 30 are the headline
  replay) and 180 days of hourly candles (the most GeckoTerminal serves without a key) for back-to-back 30-day
  windows, each after its own 30-day lookback. Also CoinGecko's JitoSOL/SOL ratio over the same days (daily past 90
  days) and the pool's active liquidity read once now. For the LVR check, 31 days of 1-minute and 180 days of 5-minute
  candles, and the current perp funding (CoinGecko derivatives). All are saved (`snapshot.json`,
  `snapshot-hourly.json`, `fine-60.json`, `fine-300.json`, `funding.json`); the fresh fetch takes about 20 minutes at
  the keyless rate. `pnpm -C sol/agent replay --data <snapshot.json> --hourly <snapshot-hourly.json> --minute
  <fine-60.json> --five <fine-300.json> --funding <funding.json>` reruns offline with the same numbers. `--out <dir>` (default `~/.familiar/sol-replay`) and
  `--days <n>` (default 30). The replay runs SOL/USDC only (its world prices SOL and JitoSOL) and refuses another
  pool's snapshot. `pnpm -C sol/agent replay-data -- --pool jup-usdc [--out <dir>]` fetches and saves the JUP/USDC
  pool's data in the same format (61 days of 15-minute and 180 days of hourly candles) with `gaps.json`: how many
  candle slots have no candle (DES-991).
- The council is `Council.meet` with the real executor, tier limits and scorer, every hour, on rules without a model:
  Lumen and Nyx do not answer (every candidate is scored, Nyx opposes) and Kit takes the first option each formula
  leaves. Its tools are `scoring.ts` over sol/data, fed only the candles that closed before the meeting.
- ③a leaves every signature request unsigned (the demo tiers: LP 2, rebalance 1, hedge 1, LST 2); ③b has the owner sign
  each one right after the meeting, at the meeting's price (it starts the job's wait, as on chain).
- ③c is a test variant, not what the program does: a range move swaps nothing. Its move tool offers one candidate, the
  current width slid so the position's own tokens fill it (one-sided when they are all one token), priced by the same
  scorer with no swap and the network fee as its cost. So the LP tier limit, which measures the swap, never blocks it,
  and the council's gate (unchanged) moves only when the slid range beats the current one. The rule code is the same;
  only the replay's program and move tool differ.
- ④ asks whether the top tier gains (DES-989): every job starts at Tier 3 (`jobs.ts`: an LP move shifts the range up
  to 4 widths alone, rebalance swaps 50% of the vault, hedge 75% of the LP delta, LST 20%), nobody signs what is still
  over it (a narrower range needs the owner at any tier), and the short the hedge job keeps is counted as a real SOL
  perp short, outside the vault's tier base: marked to every close, a 0.05% taker fee on each change of size (an
  assumption), no funding (no history; `--funding` adds a sensitivity line per rate: a saved current rate, or the mean
  of the outside-signal sampler's file), no collateral modelled. ④a moves as the council does now (DES-965), ④b as ③c.
  The report answers against the starting $1,000 and against hold, with the close and the conservative LVR, and
  splits ④a by source (fees, LVR, hedge, staking, costs, SOL exposure).
- Fees: each bar's volume inside the range × the fee rate × L / (active L + L), left uncollected in the position until
  a move closes it. A range move swaps the position's tokens and fees in our pool (fee, price impact, network fee); a
  rebalancing swap uses idle tokens and leaves what it buys idle, as the program does. LVR is summed bar by bar on
  candle closes, so it is on the low side (more so on hourly candles); the report reruns the headline days on hourly
  candles to show how much the candle length moves the numbers, and the windows add a conservative LVR (each candle's
  larger of the close LVR and the one its high and low imply, Parkinson variance) with vs hold under it. The same
  positions' close LVR is measured again on 1-minute (headline) and 5-minute (windows) candles (`src/replay/fine.ts`):
  the same decisions, a finer look at the price. Finer closes also bounce trade to trade (negative lag-1
  autocorrelation, realized variance growing as candles shrink), which is not arbitrage, so the report also gives the
  finer LVR scaled by the replay candles' realized variance over the finer candles' (noise-corrected).
- The tables are at 0.04%, the mainnet pool's own rate. 0.20% (our devnet pool's rate) is in the appendix and the JSON
  only: it counts the 0.04% pool's volume at 0.20%, an income no 0.20% position would get.
- Not replayed: outside signals (no open-interest or funding history), the active liquidity's changes, funding for the
  hedge (③'s paper hedge is not in the value), token safety and depegs (passed), scored results (tiers stay put).
- The replay's Lumen is not Claude: live, the formulas set the gates and Claude picks among the options that pass and
  explains them; here Kit takes each formula's best, so the replay measures the formulas, not Claude's choices.

## Ports

`src/ports.ts` is what this package needs from the others. `src/fake.ts` stands in for the demo:

| Port | Owner | Now |
|---|---|---|
| `MarketData` | sol/data (DES-963/964/967/969) | `coingecko.ts` over `@familiar/sol-data`: token safety, reference, outside signals (`signals.ts`), the scoring tools (move, rebalance, LST), the paper hedge and scored results (`scoring.ts`, `results.ts`) |
| `StakePool` | sol/devnet (DES-962/968) | live data: our devnet test JitoSOL stake pool's ratio, read from the chain; demo: a fixed ratio |
| `VaultProgram` | sol/program (DES-961) | `SOL_AGENT_PROGRAM=chain`: sol/program's `SolanaVaultProgram` over RPC (`chain.ts`), the vaults whose agent is this key on our devnet pool, earned fees added up across moves. Otherwise the in-memory demo vault that checks the same Tier rules and, like the program, refuses an agent instruction without a fresh reference near the pool price; with live data it holds our devnet test tokens and takes the devnet pool's price on every read (`devnet.ts`) |

## HTTP API

See the header of `src/http.ts`. Types for the web are exported from `@familiar/sol-agent/types`.

`GET /pools` gives the pool cards (`PoolStats`), one per pool id: the mainnet Orca pool whose data drives the scores
(`sol-usdc`: SOL/USDC Czfq…44zE, `jup-usdc`: JUP/USDC 4Ui9…3szP, both 0.04% fee), with its last 24 h volume, liquidity (`reserve_in_usd`) and trades (buys + sells) from
CoinGecko's onchain pool endpoint (GeckoTerminal when there is no key).
`feeAprEstimate` is volume × fee × 365 / liquidity: the whole pool's yield, not one position's. The endpoint answers at
once with the last good numbers (null before the first read, which starts with the agent) and refreshes in the
background at most every 5 minutes, failed or not, so a page load never waits behind a meeting's CoinGecko reads and an
outage costs one read per 5 minutes. A failed read, or an answer without the numbers, keeps the last ones and is
logged; `fetchedAt` says how old they are. In demo
data mode the numbers are fixed near each pool's real size and marked `provider: "demo"`.

`GET /vaults/:v` gives `depositUsd` (what the owner put in, net of withdrawals) and `depositSource`, for the vault
page's "since deposit". The program keeps no deposit total, so with the chain program the agent reads the vault's
transactions for the program's `Deposited` and `Withdrawn` events (`src/deposits.ts`), counted only while the vault
program itself is running (anyone can name the vault in their own program's transaction and log the same bytes). It
lists every page back to the last transaction read, reads them oldest first a few dozen per pass (a few seconds apart),
and later only the new ones, at most once a minute per vault, behind the page (a page load never waits on it). A pass
that fails keeps what it read and waits the minute; a transaction a lagging node does not have yet is read again, never
skipped. A listing of more than 5000 new transactions (or 20000 counting failed ones) is not read and is tried again an hour
later. A net at or below
zero (more taken out than put in), or a token it cannot value (the position NFT taken out by hand), falls back too. Each flow is valued
at the pool price of the agent's meeting snapshot nearest to it (the price now before any meeting); USDC is exact.
Until that read is done, or for a token it cannot value, `depositSource` is `first-meeting` (the vault's value at its
first meeting, the Track record's `startUsd`), and with no meeting yet `current-value` ("since deposit" is then zero).
The demo vault keeps its own figure (`demo`).

sol/program's adapter is behind `VaultProgram` (see `prepare` in `src/ports.ts`): a range move is close_position, swap
(job lp) and open_position with the same width in one transaction, and without the swap for the council's moves
(`swap: false`); leaving the pool is `close_range` (close_position only); a rebalance is swap with a raw amount and job
rebalance; every agent instruction but set_tier carries the meeting's CoinGecko reference.

With the chain program:

- The vault list is the chain's vaults whose agent is this key, read at start, every minute, and when a request names
  a vault not on the list (at most every 15 s), so a vault the web just created is found on its first request.
- Anyone can create a vault naming this key as its agent, so only vaults on our devnet pools run (the data, reference
  price and token checks have a profile for those pools alone), 25 at most (`MAX_VAULTS`), first come: a running vault keeps its place, so new ones only take free places.
  The others are logged once and left alone.
  Known limit (out of the hackathon's scope): 25 spam vaults on our pools still keep a new user's vault from running;
  closing that needs the web's create flow to register vaults.
- Waits follow the vault's `readyAt` (the wait it stores for the current Tier, which the owner can change).
- An owner's transaction expires about a minute after it is built. The sign screen asks for a fresh one with
  `POST /signatures/:id/tx` when it opens. When none can be built, the job holds instead of asking the owner.
- A job's pending request expires when a later meeting acts on that job, files a newer request for it, or holds it
  (the council no longer wants that move; a hold because the pool is off the reference price counts, so the owner is
  not left a trade at the off price). A meeting that is blocked, waits out the job's clock, or holds only because Kit's
  model did not answer leaves it, and a hold leaves a rehearsal's forced request (the formula never wanted that move).
  An owner's transaction confirmed on chain still answers its request after it expired: the move happened, so the
  record says signed. Known limit: such a late answer has no time bound, and a newer request for the same job stays
  pending until the next meeting settles it.
- A signature answer must be the requested instruction on this vault, signed by its owner, and not older than the
  request.
