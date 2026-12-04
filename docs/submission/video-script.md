# Demo video script (target 3:00)

Recorded by a person, in English, in their own voice. Voice only: no music, no text-to-speech or AI voice (ElevenLabs
included). No video speed-up, 720p or higher, 2–4 minutes. Waiting can be cut; mark each cut with a short "· cut ·"
title. Upload the video on ETHGlobal.com with the project submission.

Scene order follows the plan's demo script: start → choose the range → the agents act alone → over-limit signature →
scorecard and Tier up → the owner lowers the Tier.

**Narration only** is what the person reads. *On screen* is what to show. Lines marked **Caption** are text overlays.

---

## 0:00 — Intro (≈20 s)

*On screen:* Familiar home page.

**Narration:**
Providing liquidity on Uniswap pays, but only while the price stays in your range. Someone has to watch it all day and
decide when to move. Familiar is an agent that tends your position within limits you set. As its results build up, it
is trusted with more, and you can set that back at any time.

## 0:20 — Create a vault and choose the range (≈30 s)

*On screen:* New vault: pick the ETH/USDC pool on Unichain Sepolia. The chat shows the range card over the 7-day
price histogram; type "a bit narrower". Enter the deposit, pick the **Medium moves** preset, and sign with MetaMask.

**Caption:** Testnet pools have no outside traders. Prices are replayed from Unichain mainnet history (Unichain) and
follow the live Chainlink HBAR/USD feed (Hedera). All fees come from replayed trades.

**Narration:**
I pick a pool, and choose the range in chat: the card shows how often each width would have stayed in range last
week, and I can just say "a bit narrower". I deposit and pick a preset. Medium moves lets the agents reach Tier 2, a
quarter of the vault on their own. The vault starts at Tier 0, so every move needs my signature.

## 0:50 — The agents act alone (≈35 s)

*On screen:* A vault already at Tier 1 (show its Tier chip). The price nears the range edge. Expand the meeting:
Lumen's candidate table with scores, Nyx's gates all passing, Kit's decision. Then the activity line "moved alone" with
the transaction link, and the HCS record link.

**Caption:** The replayer runs the market at 30× (1 minute every 2 seconds). This is the market's clock, not video
speed-up.

**Narration:**
This vault has earned Tier 1. The price nears the edge, so the agents wake up. Lumen proposes ranges, and every number
comes from a tool: expected fees minus expected loss minus the cost of moving. Nyx checks the limits, the reference
price, and simulates the exact transaction. Kit moves the range. It fits the Tier, so the agent wallet sends it alone
and the Uniswap hook checks the same limit inside the pool. The whole meeting is on Hedera Consensus Service.

## 1:25 — Over the limit: the owner signs (≈40 s)

*On screen:* A bigger move. Nyx's simulation reverts; the signature card shows the decoded reason and the deadline.
Sign in MetaMask. The move executes and the hook passes it. Then the same flow on the Hedera vault, with HashScan.

**Narration:**
Now volatility jumps and the agents want a bigger move. Nyx simulates it, and the hook would revert: the swap is over
this Tier's share. So it becomes a signature card, with the reason and a deadline. I sign in MetaMask, and the hook
lets my signed move through. Without my signature, nothing happens. The same contracts run on Hedera, where the agent
acts on a pool that follows live Chainlink prices.

## 2:05 — Scorecard and Tier up (≈30 s)

*On screen:* The ledger: Tier step chart, the filters All / Alone / Signature / Tier change, each row's
score against holding, HashScan links. The Tier rises 1 → 2 with its reason.

**Narration:**
Every executed move is scored against simply holding. Four of the last five since the last change beat holding, so the scorer raises the
Tier, never past the preset's ceiling. One move more than one percent worse would drop it at once. Each change and its
reason are on Hedera, and each score goes to the agent's ERC-8004 reputation.

## 2:35 — The owner lowers the Tier (≈20 s)

*On screen:* Type "Lower my tier to 0." (or use the Tier chip) → Tier 0. The vault and the HCS log show the change
"by owner".

**Narration:**
And I stay in charge. One line in chat drops the agents to Tier 0, at once. Raising it again needs my signature. The
agents can never raise their own Tier.

## 2:55 — Close (≈10 s)

*On screen:* Architecture diagram from the README, then the repository link.

**Narration:**
Familiar: agents earn autonomy by results, and the chain enforces the limits.

---

## Reading time

Narration: about 380 words, 2:30 at 150 words per minute; with pauses for the on-screen actions, about 3:00. Count
again after edits:
`awk '/^\*\*Narration:\*\*/{f=1;next} /^(##|---|\*On screen|\*\*Caption)/{f=0} f' docs/submission/video-script.md | wc -w`

## Before recording

- Check every on-screen claim against the live app on the day: Tier numbers, which vault is at which Tier, the
  transaction and HashScan links.
- Show the 30× caption whenever replayed prices are on screen.
- The chat lowers the Tier only on a plain instruction such as "Lower my tier to 0."; a negation or a question is
  answered without changing anything.
- Never describe a Tier change as the agents getting smarter or growing. The agents stay the same; only the delegated scope changes.
