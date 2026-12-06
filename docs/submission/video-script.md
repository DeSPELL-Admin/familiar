# Demo video script v3 (cut runs 3:36, under 4:00)

A person records the English narration in their own voice; the screen recording and the edit are done separately and
the voice is laid over them. Voice only: no music, no text-to-speech or AI voice (ElevenLabs included). No video
speed-up, 720p or higher (recorded at 1920×1080), 2–4 minutes (Hedera asks for 5 or less). Waiting can be cut; mark
each cut with a short "· cut ·" title. Zooming into small text (a crop) is fine; it is not a speed-up. Upload the video
on ETHGlobal.com with the project submission.

One version. Goals, the group chat with @agent, and outside signals are live (commit cc8e0c4), so the earlier fallback
(version B, v1 screens only) is dropped. The narration never says "council"; the screen keeps its "Council #n" labels.

**Narration** is what the person reads. *On screen* is what the recording shows. **Tags** are small labels in a corner
of the frame; a **Caption** is a larger line at the bottom. *Proof* is the link or code line the scene must show, so
every claim can be checked.

Vaults: the Hedera demo vault `0x92c8…B0BC` (HBAR/USDC, Tier 3, owned by the test wallet) and the Unichain demo vault
`0x631f…2E8E` (ETH/USDC, Tier 1, the same owner).

---

## 1 · 0:00 — Hook: a real meeting (≈17 s)

*On screen:* Straight into the Hedera demo vault's Council #27: its **Woke on: pool 1.7% above Coinbase** and
**Blocked** chips, zoomed. Kit's reply (we are keeping your range; the outside price gap of 1.7%), the **Range held**
card with Nyx's price check and the **HCS #361 · decision** link, then one or two seconds of that HCS record on
HashScan.

**Tags:** Multi-agent · Hedera HCS audit log

*Proof:* the HCS record of that meeting (topic 0.0.11718992, message #361).

**Narration:**
Three AI agents are arguing about my money. Lumen spotted the pool 1.7 percent above Coinbase. Nyx blocked the move.
Kit decided to hold. They run my liquidity on Hedera, and every meeting's decision is on-chain.

## 2 · 0:17 — What Familiar is (≈20 s)

*On screen:* The start screen, cropped to the three characters and the headline (its step cards still say the agents
meet every hour, which the live server no longer does). Then the vault's Autonomy card (Tier), zoomed.

**Narration:**
Familiar is a team of AI agents that manages your Uniswap liquidity. Lumen reads the market, Nyx checks the risk, Kit
decides. Like a new hire, they start with little freedom. Their Tier rises by itself only when their moves beat just
holding, and I can change it anytime.

## 3 · 0:38 — Create a vault (≈20 s)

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
Tier zero. It's a Uniswap v4 position with our hook attached.

## 4 · 0:59 — Back to that meeting (≈35 s)

*On screen:* Council #27 again: **Show meeting** → Lumen's "What Lumen saw outside the pool" box (HBAR perp funding
2.9× its 7-day average on Hyperliquid, the pool 1.7% above Coinbase, an FOMC rate decision in 4 days), zoomed so the
sources read → Nyx's checks with the price gap it allows halved to 1% and the gain it asks doubled while an outside
signal is on → Kit's hold → the **HCS #361 · decision** link → the HashScan transaction that put the meeting record on
Hedera, held for a few seconds and zoomed on its status (SUCCESS), type (SUBMIT MESSAGE) and topic.

**Tags:** Real-time data: Chainlink · Coinbase · Hyperliquid · HCS topic 0.0.11718992

**Caption** (over HashScan): HCS topic 0.0.11718992 · message #361 · tx 0.0.11716147@1796525736…

*Proof:* the HCS record of that meeting; the signal sources named in the box.

**Narration:**
Let's go back to that meeting. The agents only meet when there's a reason, and this one came from outside the pool.
Lumen brings what it saw, with sources. With an outside signal on, Nyx halves the price gap it allows and asks twice the
gain before any move. So Kit holds. Outside signals can only make them more careful. What they saw, and why they held,
is on Hedera.

## 5 · 1:32 — Set a goal (≈20 s)

*On screen:* The Unichain demo vault (the owner's view). **Set a goal** → −3% against holding · Normal · Stack ETH →
**Apply now** (the owner's session, no transaction) → Kit's **Goal changed** card: Applied, the rules Nyx and Lumen now
follow (Kit's is unchanged at Normal), and its **HCS #389 · goal** label, zoomed.

**Tags:** Unichain · Uniswap v4

*Proof:* HCS message #389 for the goal (topic 0.0.11718992).

**Narration:**
On a vault I own, I set a goal: never fall more than three percent behind just holding, and end with more ETH. No
transaction. Nyx's and Lumen's rules change, and the goal is recorded on Hedera.

## 6 · 1:53 — Talk to them (≈21 s)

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
it becomes a goal card I can apply or ignore.

## 7 · 2:12 — The same move: refused alone, through with my signature (≈45 s)

*On screen:* The Hedera demo vault. **Adjust the range** → **Wide ±10%**. The card's `simulate_move` row: "Without
your signature it reverts:" **WidthChanged** — "The new range is 2010 ticks wide but must stay 1000; the agents keep
the owner's width", zoomed. **Sign in MetaMask** on the same card signs that same move once. The recording signs with
a test wallet in the browser, so no MetaMask window appears; the wait for the transaction is cut. The result card
(Signed · done: the agent wallet sent the signed move), then the HashScan transaction, held and zoomed on SUCCESS and
its hash. Then the width check and the hook lines that run it, from the live commit. Last, the position card with the
wider range (0.0438–0.0535).

**Tags:** Uniswap v4 hook · WidthChanged · HashScan · tx 0x22cd0781…

**Caption** (over HashScan): HashScan · Hedera Testnet · tx 0x22cd0781…

*Proof:* HashScan transaction 0.0.7314364@1796544956.807642099 (hash 0x22cd0781…); the width check
[`FamiliarLimits.sol#L99-L111`](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/contracts/src/libraries/FamiliarLimits.sol#L99-L111), run on every unsigned agent
move inside the pool by [`FamiliarHook.sol#L119-L138`](https://github.com/DeSPELL-Admin/familiar/blob/13f7c91/contracts/src/FamiliarHook.sol#L119-L138) (main 13f7c91;
both files are the same as at the live commit cc8e0c4). The video shows lines 106–110 of the width check with that path
and those line numbers.

**Narration:**
Now I want a wider range. The agents can shift a range, but never change its width, at any Tier. If they tried alone,
the vault and its Uniswap hook would refuse it: WidthChanged. So it needs my signature. I sign, and the same move goes through.

## 8 · 2:57 — Results set the Tier (≈22 s)

*On screen:* Track record, zoomed: the Tiers table (4 of the last 5 beat holding raises it, one move more than 1%
worse drops it), then each agent's score with its ERC-8004 link. Not the Tier-change chart, which is still empty. Then the
scorer test on a local chain, its real output at real speed, zoomed on the result lines: one move 1.775% worse than
holding, Tier 2 → Tier 1.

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

## 9 · 3:18 — Built on, and close (≈18 s)

*On screen:* "Built on" in two columns (about 6 seconds):

- **Uniswap v4:** vault = v4 position + Familiar hook · the hook enforces the Tier share, the cooldown and the width ·
  the same code on Hedera and Unichain
- **Hedera:** contracts on Hedera EVM · meetings on HCS · Chainlink price, HashScan

Then the closing lines, then the live app address: familiar.despell.io.

**Narration:**
Built on Uniswap v4 and Hedera. AI agents that earn autonomy by results. A hook that enforces the limit. And you stay
in charge. Try it at familiar dot despell dot io.

---

## Reading time

At about 140 words a minute, with pauses for what is on screen. Count after edits:

| Narration words | Reading | With pauses |
|---|---|---|
| 384 | ~2:44 | ~3:36 |

## Before recording

- Check every on-screen claim against the live app on the day: which vault is at which Tier, the links, the goal and
  signal wording.
- Never describe a Tier change as the agents getting smarter. The agents stay the same; only what they may do alone
  changes.
- Everything but the two slides (Built on, close) and the code view is the live app, an explorer, or the scorer test
  output, recorded at real speed. Waiting for a wallet, a reply or a transaction is cut, never sped up.
- Every transaction on screen (the meeting record at 0:00 and 0:59, the signed move at 2:12) is opened on HashScan and
  held for a few seconds, with the first characters of its hash or id in a caption.
- At 2:12 the vault must be at Tier 1 or higher, past its cooldown (Tier 3: 5 minutes after the last move) and with no
  meeting running. The vault checks Tier 0 and the cooldown before the width, so otherwise the row names
  `SignatureRequired` or `CooldownActive` instead of `WidthChanged`. A retake can pick Balanced ±5% on the now wider
  range: that is also a width change.
- Goals only tighten, and they survive restarts (they are read back from HCS). The Unichain vault's goal was applied
  once, at 1:32; a retake of that Apply needs another owned vault. The Hedera vault gets no goal: at 1:53, "Be more
  careful" stops at the card, so that scene can be retaken.
- The full view behind **Show meeting** for a hold (Lumen's box, Nyx's checks) lasts only until the server restarts;
  after that a hold shows its HCS summary. The 0:00 and 0:59 footage was recorded before any redeploy.
- The shot list (vault, screen, state to prepare, clicks, transactions, fallback) is kept with the recordings, outside
  the repository.
