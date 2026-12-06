# Demo video script v2 (target 3:30)

A person records the English narration in their own voice; the screen recording and the edit are done separately and
the voice is laid over them. Voice only: no music, no text-to-speech or AI voice (ElevenLabs included). No video
speed-up, 720p or higher (recorded at 1920×1080), 2–4 minutes (Hedera asks for 5 or less). Waiting can be cut; mark
each cut with a short "· cut ·" title. Zooming into small text (a crop) is fine; it is not a speed-up. Upload the video
on ETHGlobal.com with the project submission.

There are two versions. They share the opening, the signature, the scorecard and the close.

- **Version A** — goals, the group chat with @agent, and outside signals are live by the code freeze (2026-12-06 17:00
  KST). Mock-ups of these screens: DES-928.
- **Version B** — they are not live. The same time slots use the screens that are live today (v1).

**Narration** is what the person reads. *On screen* is what the recording shows. **Caption** lines are text overlays.
*Proof* is the link or code line the scene must show, so every claim can be checked.

---

## 0:00 — Hook and one-line pitch (≈20 s)

*On screen:* The Hedera demo vault's activity: a "Range moved · Done alone" card. Then its HashScan transaction,
zoomed so the status and the hash read.

*Proof:* HashScan transaction of the agent wallet's move.

**Narration:**
On Uniswap you earn fees only while the price stays in your range. Someone has to watch all day and decide when to move.
Familiar is a council of AI agents that does the watching, within limits the chain enforces. Here, it moved a range
alone, on Hedera.

## 0:20 — The council and the Tier (≈20 s)

*On screen:* Start screen with the three characters. Then the vault's Autonomy card, zoomed.

**Narration:**
There are three agents. Lumen reads the pool. Nyx checks the risk. Kit decides. How much they may move alone is their
Tier. It rises only with results, and you can drop it at any time.

## 0:40 — Create a vault and set a goal (≈30 s)

### Version A

*On screen:* The new-vault chat: pool → range card over the 7-day histogram → deposit (not signed; cut). Then the
Unichain demo vault, which the test wallet owns: **Set a goal** → loss limit −3% against holding, Normal pace, Stack
ETH. The goal card shows what Lumen, Nyx and Kit each change; press **Apply** (the owner's session, no transaction).
Then the goal card's HCS link.

*Proof:* HCS message for the goal (topic 0.0.11718992).

**Narration:**
I pick a pool, a range, and deposit. Then I set a goal: never fall more than three percent behind just holding, and end
with more ETH. Each agent shows the rule it changes. A goal can only make them more careful, so it needs no transaction.
I apply it, and it goes on Hedera.

### Version B

*On screen:* New vault: pool → range card over the 7-day histogram → deposit → preset **Medium moves** → signature card.

**Caption:** Testnet pools have no outside traders. Unichain replays mainnet trades; the Hedera pool follows the live
Chainlink HBAR/USD feed.

**Narration:**
I pick a pool, and the range card shows how often each width stayed in range last week. I deposit, and pick a preset:
the highest Tier the agents can ever earn. The vault starts at Tier zero, so every move needs my signature.

## 1:10 — A meeting, and why it woke (≈45 s)

### Version A

*On screen:* The Hedera demo vault's Council #27 divider with its **Woke on: pool 1.7% above Coinbase** chip. Show
meeting: Lumen's "What Lumen saw outside the pool" box (HBAR perp funding 2.9× its 7-day average on Hyperliquid, the
pool 1.7% above Coinbase, an FOMC rate decision in 4 days), zoomed so the sources read; Nyx's checks with the price
limit halved to 1% and the bar doubled while an outside signal is on; Kit holds. Open the HCS link (#361).

*Proof:* the HCS record of that meeting; the signal sources named in the box.

**Narration:**
The council wakes for a reason, and says which. This time it is outside the pool: the pool is almost two percent above
Coinbase. Lumen brings what it saw, with sources: funding, the gap, and a Fed decision in four days. With an outside
signal on, Nyx halves the price limit and doubles the bar for a move. Kit holds. Outside signals can only wake them and
make them more careful. Every word of the meeting is on Hedera.

### Version B

*On screen:* A meeting divider with its wake reason (near the range edge). Expand the meeting: Lumen's candidate table
with scores, Nyx's checks, Kit's decision and the tool tags on each number. Open the HCS link.

*Proof:* the HCS record of that meeting.

**Narration:**
The council only wakes on a number: here, the price near the edge. Lumen proposes ranges, and every number comes from
a tool: expected fees, minus expected loss, minus the cost of moving. Nyx checks the limits and the reference price,
and simulates the exact transaction. Kit decides. The whole meeting is on Hedera.

## 1:55 — Talk to the council (≈25 s)

### Version A

*On screen:* The Unichain demo vault (the owner's session). Type "@" — the agent picker. Send "@Nyx why did you
oppose?". Only Nyx answers, with tool numbers. Then "Be careful this week" → a goal card with a tighter goal → Apply.

**Narration:**
I can ask one agent directly. Nyx answers with the numbers behind the no. And I can just say: be careful this week. It
becomes a goal card.

### Version B

*On screen:* Quick button **Why this range?** → Kit's answer. Then **How are we doing today?** → Kit's answer from the
track record.

**Narration:**
I can ask the council anything. Why this range? Kit answers from the meeting. How are we doing today? Kit answers from
the track record, against simply holding.

## 2:20 — A wider range: I sign (≈30 s)

*On screen:* **Adjust the range** to a wider width. Nyx's simulation shows the width check (`WidthChanged`), zoomed so
the reason reads; the signature card shows the reason and the deadline. Sign (the wait for the transaction is cut; the recording signs with a
test wallet in the browser, so no MetaMask window appears and the card goes straight to its result). The
result card, then the Uniscan transaction zoomed on its status and hash, then the width check and the hook line on
GitHub (zoomed).

*Proof:* Uniscan transaction; the width check
[`FamiliarLimits.sol#L99-L119`](../../contracts/src/libraries/FamiliarLimits.sol#L99-L119), run on every agent move by
[`FamiliarHook.sol#L109-L145`](../../contracts/src/FamiliarHook.sol#L109-L145).

**Narration:**
Now I want a wider range. The agents may shift a range, but never change its width, at any Tier. So a wider range
always needs my signature. The card shows why, and a deadline. I sign, and the hook lets my move through. Without my
signature, it cannot happen.

## 2:50 — Results set the Tier (≈25 s)

*On screen:* Track record: each move scored against holding, the Tier ladder, the agents' ERC-8004 links. Then 5–8
seconds of the scorer test on a local chain, zoomed on its one result line: Tier 2 → Tier 1 after one bad move.

**Caption** (over the test line): Test environment: real contracts on a local anvil chain.

*Proof:* ERC-8004 identity on HashScan; `server/src/scorer/anvil.e2e.ts` test "one move more than 1% worse than holding
drops Tier 2 to Tier 1 at once".

**Narration:**
Every move is scored against simply holding. Four wins out of five raise the Tier. One move more than one percent worse
drops it at once. Each score also goes to the agents' ERC-8004 reputation.

## 3:15 — Close (≈15 s)

*On screen:* One slide: how it fits together, and four lines. Then the live app address: familiar.despell.io.

**Narration:**
Agents earn autonomy by results. The chain enforces the limit. You stay in charge. Try it at familiar dot despell dot
io.

---

## Reading time

At about 140 words a minute, with pauses for what is on screen. Count each version after edits:

| Version | Narration words | Reading | With pauses |
|---|---|---|---|
| A | 353 | ~2:30 | ~3:40 |
| B | 317 | ~2:10 | ~3:20 |

## Before recording

- Check every on-screen claim against the live app on the day: which vault is at which Tier, the links, the goal and
  signal wording.
- Show the testnet caption whenever replayed prices are on screen.
- Never describe a Tier change as the agents getting smarter. The agents stay the same; only what they may do alone
  changes.
- Everything but the closing slide is the live app or an explorer, recorded at real speed (over two minutes of live
  demo). Waiting for a wallet or a transaction is cut, never sped up. Explorer pages are opened once before the take so
  they load at once.
- The shot list (vault, screen, state to prepare, clicks, transactions, fallback) is kept with the recordings, outside
  the repository.
