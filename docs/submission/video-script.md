# Demo video script v2 (target 3:30–3:40)

A person records the English narration in their own voice; the screen recording and the edit are done separately and
the voice is laid over them. Voice only: no music, no text-to-speech or AI voice (ElevenLabs included). No video
speed-up, 720p or higher (recorded at 1920×1080), 2–4 minutes (Hedera asks for 5 or less). Waiting can be cut; mark
each cut with a short "· cut ·" title. Zooming into small text (a crop) is fine; it is not a speed-up. Upload the video
on ETHGlobal.com with the project submission.

There are two versions. They share the opening, the signature, the scorecard and the close, and they run in the same
order: the problem, the council, then a meeting before the one-minute mark.

- **Version A** — goals, the group chat with @agent, and outside signals are live by the code freeze (2026-12-06 17:00
  KST). Mock-ups of these screens: DES-928.
- **Version B** — they are not live. The same time slots use the screens that are live today (v1).

**Narration** is what the person reads. *On screen* is what the recording shows. **Caption** lines are text overlays.
*Proof* is the link or code line the scene must show, so every claim can be checked.

---

## 0:00 — The problem, and Familiar in one line (≈20 s)

*On screen:* One slide with the problem: a price line leaving a range band, and "Fees stop when the price leaves your
range." Then the Hedera demo vault's activity: a "Range moved · Done alone" card. Then its HashScan transaction, held
for a few seconds and zoomed so the status (SUCCESS) and the hash read.

**Caption** (over HashScan): HashScan · the agents' own move · tx 0x1234abcd… (the first characters of its hash).

*Proof:* HashScan transaction of the agent wallet's move.

**Narration:**
On Uniswap you earn fees only while the price stays in your range, so someone has to watch it all day. Familiar is a
council of AI agents that does the watching, within limits the chain enforces. Here, it moved a range alone, on Hedera.

## 0:20 — The council and the Tier (≈20 s)

*On screen:* Start screen with the three characters. Then the vault's Autonomy card, zoomed.

**Narration:**
There are three agents. Lumen reads the pool. Nyx checks the risk. Kit decides. How much they may move alone is their
Tier. It rises only with results, and you can drop it at any time.

## 0:40 — A meeting, and why it woke (≈50 s)

### Version A

*On screen:* The Hedera demo vault's Council #27 divider with its **Woke on: pool 1.7% above Coinbase** chip. Show
meeting: Lumen's "What Lumen saw outside the pool" box (HBAR perp funding 2.9× its 7-day average on Hyperliquid, the
pool 1.7% above Coinbase, an FOMC rate decision in 4 days), zoomed so the sources read; Nyx's checks with the price
gap it allows halved to 1% and the gain it asks for doubled while an outside signal is on; Nyx blocks the move and Kit
keeps the range. Open the meeting's **HCS #361 · decision** link: the HashScan transaction that put the meeting record
(Lumen's read, Nyx's checks, Kit's reasons, the outside signals) on Hedera, held for a few seconds and zoomed on its
status (SUCCESS), type (SUBMIT MESSAGE) and topic.

**Caption** (over HashScan): HCS topic 0.0.11718992 · message #361 · tx 0.0.11716147@1796525736…

*Proof:* the HCS record of that meeting; the signal sources named in the box.

**Narration:**
The council wakes for a reason. This time it comes from outside: the pool is 1.7 percent above Coinbase. Lumen brings
what it saw, with sources. With an outside signal on, Nyx halves the price gap it allows, and asks twice the gain before
a move. Kit holds. Outside signals can only wake them and make them more careful. What they saw, and why they held, is
on Hedera.

### Version B

*On screen:* A meeting divider with its wake reason (near the range edge). Expand the meeting: Lumen's candidate table
with scores, Nyx's checks, Kit's decision and the tool tags on each number. Open the HCS link: the HashScan
transaction, held for a few seconds, with the same kind of caption as version A.

*Proof:* the HCS record of that meeting.

**Narration:**
The council only wakes on a number: here, the price near the edge. Lumen proposes ranges, and every number comes from
a tool: expected fees, minus expected loss, minus the cost of moving. Nyx checks the limits and the reference price,
and simulates the exact transaction. Kit decides. The whole meeting is on Hedera.

## 1:30 — Set a goal (A) or create a vault (B) (≈25 s)

### Version A

*On screen:* The Unichain demo vault, which the test wallet owns: **Set a goal** → loss limit −3% against holding,
Normal pace, Stack ETH → **Apply now** (the owner's session, no transaction). Kit posts the "Goal changed" card: the
rule each agent now follows, Applied, and its "HCS #N · goal" label, zoomed.

**Caption:** Testnet pools have no outside traders. Unichain replays mainnet trades; the Hedera pool follows the live
Chainlink HBAR/USD feed.

*Proof:* HCS message for the goal (topic 0.0.11718992).

**Narration:**
On a vault I own, I set a goal: never fall more than three percent behind just holding, and end with more ETH. A
goal can only make them more careful. I apply it, with no transaction. The card shows the rule each agent now follows,
and the goal goes on Hedera.

### Version B

*On screen:* New vault: pool → range card over the 7-day histogram → deposit → preset **Medium moves** → signature card.

**Caption:** Testnet pools have no outside traders. Unichain replays mainnet trades; the Hedera pool follows the live
Chainlink HBAR/USD feed.

**Narration:**
I pick a pool, and the range card shows how often each width stayed in range last week. I deposit, and pick a preset:
the highest Tier the agents can ever earn. The vault starts at Tier zero, so every move needs my signature.

## 1:55 — Talk to the council (≈25 s)

### Version A

*On screen:* The Unichain demo vault (the owner's session). Type "@" — the agent picker. Send "@Nyx why did we hold?".
Only Nyx answers, from the vault's last meeting, with tool numbers. Then "Be more careful" → a goal card with a tighter
goal (−1%, Calm) and its **Apply** and **Not now** buttons. The scene ends on the card; nothing is applied.

**Narration:**
I can ask one agent directly. Nyx answers with the numbers behind its checks. And I can just say: be more careful. It
becomes a goal card, for me to apply or not.

### Version B

*On screen:* Quick button **Why this range?** → Kit's answer. Then **How are we doing today?** → Kit's answer from the
track record.

**Narration:**
I can ask the council anything. Why this range? Kit answers from the meeting. How are we doing today? Kit answers from
the track record, against simply holding.

## 2:20 — The same move: refused alone, through with my signature (≈40 s)

*On screen:* **Adjust the range** from ±1% to a wider width. The card's `simulate_move` row: "Without your signature it
reverts:" **WidthChanged**, with its reason (the new width, the width it must keep, "the agents keep the owner's
width"), zoomed so the error name reads; the badge reads "Needs your signature". **Sign in MetaMask** on the same card
signs that same move (same ticks). The recording signs with a test wallet in the browser, so no MetaMask window
appears and the signature card only flashes past; the wait for the transaction is cut. The result card, then the
Uniscan transaction, held for a few seconds and zoomed on its status (Success) and hash. Then, on GitHub, the width
check and the hook line that runs it, zoomed.

**Caption** (over Uniscan): Uniscan · Unichain Sepolia · tx 0x1234abcd… (the first characters of its hash).

*Proof:* Uniscan transaction; the width check
[`FamiliarLimits.sol#L99-L119`](../../contracts/src/libraries/FamiliarLimits.sol#L99-L119), run on every agent move by
[`FamiliarHook.sol#L109-L145`](../../contracts/src/FamiliarHook.sol#L109-L145).

**Narration:**
Now I want a wider range. The agents may shift a range, but never change its width, at any Tier. Sent by the agents
alone, this move would revert: WidthChanged. So it needs my signature. I sign, and the same move goes through.

## 3:00 — Results set the Tier (≈25 s)

*On screen:* Track record: each move scored against holding, the Tier ladder, the agents' ERC-8004 links. Then 5–8
seconds of the scorer test on a local chain, zoomed on its one result line: Tier 2 → Tier 1 after one bad move.

**Caption** (over the test line): Test environment: real contracts on a local anvil chain.

*Proof:* ERC-8004 identity on HashScan; `server/src/scorer/anvil.e2e.ts` test "one move more than 1% worse than holding
drops Tier 2 to Tier 1 at once and tells the owner".

**Narration:**
Every move is scored against simply holding. Four wins out of five raise the Tier. One move more than one percent worse
drops it at once. Each score also goes to the agents' ERC-8004 reputation.

## 3:25 — Close (≈15 s)

*On screen:* One slide: how it fits together, and four lines. Then the live app address: familiar.despell.io.

**Narration:**
Agents earn autonomy by results. The chain enforces the limit. You stay in charge. Try it at familiar dot despell dot
io.

---

## Reading time

At about 140 words a minute, with pauses for what is on screen. Count each version after edits:

| Version | Narration words | Reading | With pauses |
|---|---|---|---|
| A | 335 | ~2:25 | ~3:40 |
| B | 307 | ~2:15 | ~3:25 |

## Before recording

- Check every on-screen claim against the live app on the day: which vault is at which Tier, the links, the goal and
  signal wording.
- Show the testnet caption whenever replayed prices are on screen.
- Never describe a Tier change as the agents getting smarter. The agents stay the same; only what they may do alone
  changes.
- Everything but the opening problem slide and the closing slide is the live app, an explorer, GitHub, or the one
  scorer test line, recorded at real speed (over two minutes of live demo). Waiting for a wallet or a transaction is
  cut, never sped up. Explorer pages are opened once before the take so they load at once.
- Every transaction on screen (the agents' move at 0:00, the meeting at 0:40, the signed move at 2:20) is opened on its
  explorer and held for a few seconds, with the first characters of its hash or id in a caption.
- At 2:20 the vault must be at Tier 1 or higher, and its last move more than 30 minutes old (the Tier 1 cooldown). The
  vault checks Tier 0 and the cooldown before the width, so otherwise the row names `SignatureRequired` or
  `CooldownActive` instead of `WidthChanged`. Both versions use the Unichain demo vault (Tier 1) here, not a new vault.
- Goals only tighten, and they survive restarts (they are read back from HCS). Apply only once, at 1:30 (−3%, Normal),
  on a vault with no goal yet; a retake of that Apply needs another owned vault. At 1:55, "Be more careful" stops at the
  goal card (−1%, Calm): never press Apply there, so that scene can be retaken.
- For "@Nyx why did we hold?" at 1:55, the Unichain vault's last meeting must be a hold; otherwise ask about that
  meeting.
- The full view behind **Show meeting** for a hold (Lumen's box, Nyx's checks) lasts only until the server restarts;
  after that a hold shows its HCS summary. Record 0:40 (version A) before any redeploy, or use a newer outside-signal
  meeting.
- The shot list (vault, screen, state to prepare, clicks, transactions, fallback) is kept with the recordings, outside
  the repository.
