# Demo video script v3 (cut runs 3:33, under 4:00)

A person records the English narration in their own voice; the screen recording and the edit are done separately and
the voice is laid over them. Voice only: no music, no text-to-speech or AI voice (ElevenLabs included). No video
speed-up, 720p or higher (recorded at 1920×1080), 2–4 minutes (Hedera asks for 5 or less). Waiting can be cut; mark
each cut with a short "· cut ·" title. Zooming into small text (a crop) is fine; it is not a speed-up. Upload the video
on ETHGlobal.com with the project submission.

The video to submit is the subtitled cut, `v3-voice2-sub.mp4` (3:33, 1920×1080, 30 fps). The voice is laid scene by
scene, each scene's line starting where its picture starts, with loudness evened and nothing else. English subtitles are
burned in: the narration's own words below (the address is written familiar.despell.io), timed to the voice, at the
bottom centre and moved up where they would cover text on screen (scenes 3, 6, 7 and 8). The files, the subtitle file
and the shot list are kept with the recordings, outside the repository.

One version. Goals, the group chat with @agent, and outside signals are live (commit cc8e0c4), so the earlier fallback
(version B, v1 screens only) is dropped. The narration never says "council"; the screen keeps its "Council #n" labels.

**Narration** is what the person reads. *On screen* is what the recording shows. **Tags** are small labels in a corner
of the frame; a **Caption** is a larger line at the bottom. *Proof* is the link or code line the scene must show, so
every claim can be checked.

Vaults: the Hedera demo vault `0x92c8…B0BC` (HBAR/USDC, Tier 3, owned by the test wallet) and the Unichain demo vault
`0x631f…2E8E` (ETH/USDC, Tier 1, the same owner).

---

## 1 · 0:00 — Hook: a real meeting (≈18 s)

*On screen:* A motion graphic of the Hedera demo vault's Council #27 (Dec 6, 11:55), centred, its lines shortened
from the meeting's real messages: Lumen, Kit and Nyx; Lumen's "The pool sits 1.7% away from the outside market, past
the alert line." with **Pool vs. Coinbase +1.7%**; Nyx's "1.3% off the reference price. Over the 1.0% limit." and a
**BLOCKED** stamp; Kit's "We are keeping your range where it is." and **HOLD · Range held · nothing sent**. The three
fold into the meeting's log card (**Woke on: pool 1.7% above Coinbase**, **Blocked**) and a **Recorded on Hedera ·
HCS topic 0.0.11718992 · message #361** stamp, then the Familiar name. A small corner label: Real meeting · Hedera
testnet · Dec 6. Each beat lands on its line in the voice.

*Proof:* the HCS record of that meeting (topic 0.0.11718992, message #361).

**Narration:**
Three AI agents are arguing about my money. Lumen spotted the pool 1.7 percent above Coinbase. Nyx blocked the move.
Kit decided to hold. They run my liquidity on Hedera, and every meeting's decision is on-chain.

## 2 · 0:18 — What Familiar is (≈24 s)

*On screen:* A motion graphic in the same style: **Familiar**, "a team of AI agents for your Uniswap liquidity", and
three cards (Lumen, Analyst, reads the market · Nyx, Risk, checks the risk · Kit, Lead, decides), each lit as it is
named. Then the Tier ladder as the app shows it: Tier 0 you sign every move, Tier 1 10% of the vault alone (30 min
between moves), Tier 2 25% (15 min), Tier 3 50% (5 min), with "everyone starts here" at Tier 0. **↑ 4 of last 5 beat
holding** lifts the team to Tier 1, and **You can set it anytime**, with a key, is the owner's.

**Narration:**
Familiar is a team of AI agents that manages your Uniswap liquidity. Lumen reads the market, Nyx checks the risk, Kit
decides. Like a new hire, they start with little freedom. Their Tier rises by itself only when their moves beat just
holding, and I can change it anytime.

## 3 · 0:42 — Create a vault (≈21 s)

*On screen:* **New vault** on Hedera: the HBAR/USDC pool → the range card over the 7-day histogram (labelled on the
card as sample prices; never zoomed on Lumen's time-in-range line, which comes from that sample) → the deposit → the
goal step, skipped (goals are scene 5) → the preset (how far the agents can climb) → Nyx's ladder (everyone starts at
Tier 0) → Kit's sign card. The test wallet already owns a vault on this pool (one per owner per pool), so the take
stops at the sign card; nothing is signed. "· cut ·" to the demo vault, created on Dec 4 by our deploy script, cropped to its meetings
(the position column already shows the range scene 7 widens).

**Tags:** Uniswap v4 pool + Familiar hook

**Caption** (over the demo vault): Our demo vault, created Dec 4, 2026

**Narration:**
I create the vault myself: the pool, the range, the deposit, and how far the agents can climb. Every vault starts at
Tier zero. It's a Uniswap v4 position with our hook attached. Their own wallet can move the range, but never withdraw.

## 4 · 1:03 — Back to that meeting (≈33 s)

*On screen:* The Hedera demo vault in the owner's view (wallet connected, the input open), Council #27, in one
continuous take at full frame: no cut, no zoom. The cursor rests on its **Woke on: pool 1.7% above Coinbase** chip,
then **Replay** brings the meeting back one message at a time, in order: Lumen's message and its "What Lumen saw
outside the pool" box (HBAR perp funding on Hyperliquid at 2.9× its 7-day average, the pool 1.7% above Coinbase, an
FOMC rate decision in 4 days) with the candidate ranges; Nyx's price check (the pool at 0.0510 against the Chainlink
reference at 0.0503: a gap of 1.3% against a limit of 1%, halved while an outside signal is on); Kit's hold. Then the
cursor slowly points at Nyx's 1.3% and its 1% limit, at Kit's "We are keeping your range…", and at the **HCS #361 ·
decision** link.

*Proof:* the HCS record of that meeting (message #361); the signal sources named in the box.

**Narration:**
Let's go back to that meeting. The agents only meet when there's a reason, and this one came from outside the pool.
Lumen brings what it saw, with sources. With an outside signal on, Nyx halves the price gap it allows and asks twice the
gain before any move. So Kit holds. Outside signals can only make them more careful. What they saw, and why they held,
is on Hedera.

## 5 · 1:36 — Set a goal (≈21 s)

*On screen:* The Unichain demo vault (the owner's view). **Set a goal** → −3% against holding · Normal · Stack ETH →
**Apply now** (the owner's session, no transaction) → Kit's **Goal changed** card: Applied, the rules Nyx and Lumen now
follow (Kit's is unchanged at Normal), and its **HCS #389 · goal** label, zoomed.

**Tags:** Unichain · Uniswap v4

*Proof:* HCS message #389 for the goal (topic 0.0.11718992).

**Narration:**
On a vault I own, I set a goal: never fall more than three percent behind just holding, and end with more ETH. No
transaction. Nyx's and Lumen's rules change, and the goal is recorded on Hedera. A goal can only make them stricter,
never looser.

## 6 · 1:57 — Talk to them (≈19 s)

*On screen:* The Hedera demo vault (the owner's view), cropped to the thread. Type "@" — the agent picker → **Nyx** →
"why did we hold?". "· cut ·" past the send to Nyx's "answering you" and "Lumen and Kit saw this, but stay quiet
unless you @ them.", with the band above the question left dark (it holds the scene 7 move's result card). "· cut ·"
to "Be more careful", cropped to the input → a **New goal** card (−3% vs. holding, Calm, Not applied
yet) with **Apply** and **Not now**. The scene ends on the card; nothing is applied, and the Hedera vault keeps no goal.
Nyx's answer itself is not shown. It is about the vault's latest meeting (12-06 13:55, a gap of 0.049780 against
0.049268, about 1.04%), not Council #27 from scenes 1 and 4 (1.3%), and it reads "1.0% away … past the tighter limit of
1.0%" because both are rounded to one decimal.

**Narration:**
I can talk to any of them. Only Nyx answers; the others stay quiet unless I ask. And if I just say "be more careful",
it becomes a goal card I can apply or ignore. It's only a suggestion. Nothing changes until I press Apply.

## 7 · 2:16 — The same move: refused alone, through with my signature (≈34 s)

*On screen:* The Hedera demo vault. **Adjust the range** → **Wide ±10%**, and a second of the card's `simulate_move`
row: "Without your signature it reverts:" **WidthChanged**. Then a motion graphic of that move, in the style of scenes
1 and 2: Kit (agent) → the **Uniswap v4 hook** (FamiliarHook, checks every agent move) → **Your vault** (HBAR/USDC ·
0x92c8…B0BC, Hedera testnet). The move "1000 → 2010 ticks wide" stops at the hook with a **✕ WidthChanged** stamp,
while lines 106–110 of `contracts/src/libraries/FamiliarLimits.sol` (commit cc8e0c4, line 110 highlighted) and the
caption "Enforced on-chain by the Uniswap v4 hook" show for about four seconds. Then **You sign** (the owner, once) →
**✍ signed** → the same move passes the hook as "Signed by you" (**✓ owner signature**) and the vault shows **✓ Moved
0.0438 – 0.0535**. Then the real app, short: **Sign in MetaMask** on the same card (the recording signs with a test
wallet in the browser, so no MetaMask window appears; the wait for the transaction is cut), the result card (Signed ·
done: the agent wallet sent the signed move, and the hook checks the signature on-chain), the HashScan transaction while
"Here it is on HashScan" is said, and the position card with the wider range (0.0438–0.0535) on "twice as wide".

**Tags** (over the app, not the graphic): Uniswap v4 hook · WidthChanged

**Caption** (over HashScan): HashScan · Hedera Testnet · tx 0x22cd0781…

*Proof:* HashScan transaction 0.0.7314364@1796544956.807642099 (hash 0x22cd0781…); the width check
[`FamiliarLimits.sol#L99-L111`](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/contracts/src/libraries/FamiliarLimits.sol#L99-L111), run on every unsigned agent
move inside the pool by [`FamiliarHook.sol#L119-L138`](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/contracts/src/FamiliarHook.sol#L119-L138) (main 13f7c91;
both files are the same as at the live commit cc8e0c4). The motion graphic shows lines 106–110 of the width check with
that path and those line numbers.

**Narration:**
Now I want a wider range. The agents can shift a range, but never change its width, at any Tier. If they tried alone,
the vault and its Uniswap hook would refuse it: WidthChanged. So it needs my signature. I sign, and the same move goes
through. The agent wallet sends my signed move, and the hook checks my signature on-chain. Here it is on HashScan. The
range is now twice as wide.

## 8 · 2:50 — Results set the Tier (≈25 s)

*On screen:* Track record, zoomed on the Tiers table while the study is quoted; the cursor points at **↑ 4 of last 5
beat holding** on "Four wins in five" and at **↓ >1% worse than holding** on "One move…". Then the scorer test's result
lines from a local chain, its real output: Tier 1 → Tier 2 after 4 of 5 moves beat holding, then one move 1.775% worse
than holding, Tier 2 → Tier 1. Last, each agent's score with its ERC-8004 link. Not the Tier-change chart, which is
still empty.

**Caption** (over the track record): About half (49.5%) of Uniswap v3 LPs did worse than just holding — Loesch et al.,
2021 (17 pools, May–Sep 2021)

**Caption** (over the test lines): Test environment: real contracts on a local anvil chain

**Tags:** ERC-8004 reputation

*Proof:* the study (Loesch, Hindman, Richardson, Welch, "Impermanent Loss in Uniswap v3", 2021); ERC-8004 identity on
HashScan; the scorer tests in [`server/src/scorer/anvil.e2e.ts`](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/server/src/scorer/anvil.e2e.ts):
["4 of 5 moves beating holding raise Tier 1 to Tier 2"](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/server/src/scorer/anvil.e2e.ts#L636), ["one move more than
1% worse than holding drops Tier 2 to Tier 1 at once and tells the owner"](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/server/src/scorer/anvil.e2e.ts#L672) and
["every scored move is three ERC-8004 entries on the agent wallet's one identity"](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/server/src/scorer/anvil.e2e.ts#L730).

**Narration:**
About half of Uniswap v3 LPs did worse than just holding. So every move is scored against holding. Four wins in five
raise the Tier. One move more than one percent worse drops it at once. Each score also goes to the agents' ERC-8004
reputation.

## 9 · 3:15 — Built on, and close (≈18 s)

*On screen:* "Built on" in two columns (about 6 seconds):

- **Uniswap v4:** vault = v4 position + Familiar hook · the hook enforces the Tier share, the cooldown and the width ·
  the same code on Hedera and Unichain
- **Hedera:** contracts on Hedera EVM · meetings on HCS · Chainlink price, HashScan

Then the closing lines, then the live app address: familiar.despell.io.

**Narration:**
Built on Uniswap v4 and Hedera. AI agents that earn autonomy by results. A hook that enforces the limit. And you stay
in charge. Try it at familiar dot despell dot io. The code is open source on GitHub.

---

## Reading time

At about 140 words a minute, with pauses for what is on screen. Count after edits:

| Narration words | Reading | With pauses |
|---|---|---|
| 446 | ~3:11 | ~3:33 (the recorded voice runs about 3:22 of the 3:33 cut, pauses inside lines included) |

## Before recording

- Check every on-screen claim against the live app on the day: which vault is at which Tier, the links, the goal and
  signal wording.
- Never describe a Tier change as the agents getting smarter. The agents stay the same; only what they may do alone
  changes.
- Everything but the motion graphics (scenes 1 and 2, the middle of scene 7) and the closing slides is the live app,
  an explorer, or the scorer test output, recorded at real speed. Waiting for a wallet, a reply or a transaction is
  cut, never sped up.
- The signed move at 2:16 is opened on HashScan, with the first characters of its hash in a caption. The meeting
  record is shown by its HCS #361 link (1:03) and in the scene 1 graphic.
- At 2:16 the vault must be at Tier 1 or higher, past its cooldown (Tier 3: 5 minutes after the last move) and with no
  meeting running. The vault checks Tier 0 and the cooldown before the width, so otherwise the row names
  `SignatureRequired` or `CooldownActive` instead of `WidthChanged`. A retake can pick Balanced ±5% on the now wider
  range: that is also a width change.
- Goals only tighten, and they survive restarts (they are read back from HCS). The Unichain vault's goal was applied
  once, at 1:36; a retake of that Apply needs another owned vault. The Hedera vault gets no goal: at 1:57, "Be more
  careful" stops at the card, so that scene can be retaken.
- The full view behind **Show meeting** for a hold (Lumen's box, Nyx's checks) lasts only until the server restarts;
  after that a hold shows its HCS summary. The 1:03 Replay of Council #27 needs that view; it was recorded on Dec 6
  while the view was still there.
- The shot list (vault, screen, state to prepare, clicks, transactions, fallback) is kept with the recordings, outside
  the repository.
