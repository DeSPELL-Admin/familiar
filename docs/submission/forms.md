# Submission form drafts

Drafts only. A person submits both forms and makes the repository public. Personal fields (name, email, Telegram) are
left for that person.

## ETHGlobal project submission

The field list below follows ETHGlobal's usual submission form; check it against the live form before pasting.

**Project name**
Familiar

**Short description** (under 100 characters)
AI agents manage a Uniswap v4 LP vault and earn autonomy by results; a hook enforces the limits.

**Description**
Providing liquidity on Uniswap v3/v4 pays only while the price stays in your range, so someone has to watch it all day
and decide whether to move, widen, pull out or wait. Rule-based vaults pay costs on every wiggle; handing keys to an AI
bot gives no idea what it did or why.

Familiar is an agent that tends your liquidity position within limits you set. A council of three agents decides:
Lumen (analysis) proposes ranges, Nyx (risk) checks them against the limits, the reference price and a simulation of
the exact transaction, and Kit (decision) picks one. Every number comes from a deterministic tool; the model only reads,
objects and chooses.

How much the agents may move alone is their Tier. A new vault starts at Tier 0, where every move needs the owner's
MetaMask signature. Four of the last five scored moves since the last Tier change beating "do nothing" raise the Tier one step (10%, 25%, 50% of the
vault); one move more than 1% worse drops it at once. The owner can lower it with one chat line at any time; raising
needs their signature, and the agents can never raise it themselves.

A Uniswap v4 hook enforces the Tier limit inside the pool, and the vault runs the same check. Over-limit moves pass only
with the owner's EIP-712 signature. Every meeting and Tier change is written to Hedera Consensus Service, and every
score goes to the agent's ERC-8004 reputation. It runs on Unichain Sepolia and Hedera Testnet with the same contracts.

**How it's made**
Contracts (Foundry, Solidity 0.8.26): FamiliarVault holds one v4 position per owner and moves it in a single
PoolManager `unlock` (remove, rebalancing swap, add, settle). FamiliarHook uses `beforeAddLiquidity` and
`beforeRemoveLiquidity` to re-run the shared FamiliarLimits check (Tier share of the vault swapped, range shift,
cooldown) against its own record of each vault, and has no admin functions. A factory deploys the hook with CREATE2
(salt mined with HookMiner) and trusts only its own vaults. Uniswap has no v4 on Hedera, so our scripts deploy the
unmodified v4-core 1.0.2 PoolManager there.

Server (Node 24, TypeScript, viem): a collector turns PoolManager `Swap` logs into pool snapshots with a hash; a wake
check with plain numbers decides when a vault's agents meet, so the LLM is called dozens of times a day instead of every
minute. The council runs on Claude (Haiku for Lumen and Nyx, Opus for Kit). The decision score is expected fees minus
expected LVR (Milionis et al.) minus move cost, and a move needs a gain over holding above max(2× cost, 0.1% of the
vault). Sentences cite numbers as placeholders filled from tool results, so the model cannot invent a number. An
executor holds per-owner agent wallets derived from one seed (same address on both chains), checks the move again and
sends it. A scorer compares each move with holding over the prices that actually passed and moves the Tier. HCS entries
(about 32 KB per meeting) are chunked with the Hedera SDK and read back from the Mirror Node.

Testnet pools have no traders, so a price replayer swaps our pools toward a reference price: a recorded week of the
Unichain mainnet ETH/USDC v4 pool at 30× on Unichain, and the live Chainlink HBAR/USD feed on Hedera (read each
step). Web: Next.js with MetaMask. Planning and design mockups were made before the event; all code was written during
it by AI coding agents from our issue briefs, with people making every product decision (see the README's "How AI was
used").

**GitHub repository**
https://github.com/DeSPELL-Admin/familiar

**Demo video**
TBD after recording. Upload the file on ETHGlobal.com: 2–4 minutes, 720p or higher, voice only (no music).

**Live demo**
https://familiar.despell.io (no wallet needed to watch the live demo vaults, read only: Hedera
https://familiar.despell.io/vault/hedera-testnet/0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC , Unichain
https://familiar.despell.io/vault/unichain-sepolia/0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E )

**Tech used**
Uniswap v4, Hedera (EVM, Consensus Service, Mirror Node), Unichain, Chainlink Data Feeds, ERC-8004, Claude (Anthropic
API), Foundry, Solidity, TypeScript, Node.js, viem, Next.js, MetaMask, Docker

**Prizes**

*Hedera — Smartest DeFi Agent*
The agent wallet moves the range of a vault in our Uniswap v4 pool on Hedera Testnet, decided by the agent council
(example transactions:
https://hashscan.io/testnet/transaction/0x212aee1eaa9b1bdbce115c9a3c6dd408d985fe4956c9fedbb9de34186b59f1b8 , scored
+0.68% against holding, and
https://hashscan.io/testnet/transaction/0x6ba599875aa250ff13f7f9260bca8207c89a534dc4dd4cb2e62e7faba103dded ; their
volume, and most of the fees behind that score, came from demo swaps the team ran, disclosed in the README). The
README explains setup, architecture and how the agents decide, with the full formula. Bonus points we cover: real-time
data (the Hedera pool follows the live Chainlink HBAR/USD feed, and Nyx refuses to act alone on a price older than 90
000 s, the feed's 24-hour heartbeat plus an hour); spending limits and human approval (Tier ladder, presets, on-chain
hook, owner signature for over-limit moves); an HCS audit log of every decision and Tier change (topic 0.0.11718992);
multiple agents that propose and push back (Lumen, Nyx, Kit); ERC-8004 identity and reputation for the agent wallet on
Hedera.

*Uniswap — Build with Uniswap*
A Uniswap v4 hook enforces each vault's Tier limit inside the pool (`beforeAddLiquidity` / `beforeRemoveLiquidity`),
and the vault moves its position in one PoolManager `unlock`. The README links the exact code lines; FEEDBACK.md has
what we ran into building on v4: https://github.com/DeSPELL-Admin/familiar/blob/main/FEEDBACK.md

## Uniswap Developer Feedback Form

https://developers.uniswap.org/hackathon-feedback (fields as read from the page on 12-04).

| Field | Draft |
|---|---|
| First name, Last name, Email, Telegram handle | (the person submitting) |
| Which hackathon did you participate in? | ETHGlobal Agentic Markets |
| Did you complete a project during the hackathon? | Yes |
| What did you build? | Familiar: AI agents manage a Uniswap v4 concentrated-liquidity vault on Unichain Sepolia and Hedera Testnet. A v4 hook enforces how much of the vault the agents may move alone (their Tier, earned by results); bigger moves need the owner's signature. Repo: https://github.com/DeSPELL-Admin/familiar · Feedback: https://github.com/DeSPELL-Admin/familiar/blob/main/FEEDBACK.md |
| Are you building an AI-powered or agentic project? | Yes |
| Were you able to successfully integrate Uniswap into your project? | Yes |
| How long did it take to get your first successful integration working? | (the person submitting; the contracts with the hook merged on day 1) |
| What was the biggest blocker you faced? | A hook cannot be attached to an existing pool, so on-chain limits mean our own pool, which would get almost no flow in a real market. We enforce the same check in the vault too. Details in FEEDBACK.md, point 1. |
| If applicable: what was the hardest part of building an agentic app on Uniswap? | Showing the owner why the hook blocked an agent's move: hook reverts arrive wrapped in `WrappedError`, so we wrote our own decoder for the signature card. Also, the hook only sees the vault as `sender` and the swap value only through `hookData`. FEEDBACK.md points 2, 3 and 5. |
| How helpful was the Uniswap documentation for your use case? (1–5) | (the person submitting) |
| How would you rate the support Uniswap provided overall? (1–5) | (the person submitting) |
| Do you plan to continue building the project you started at this hackathon? | (the person submitting) |
| What type of support did you use? | Technical docs (add others if used) |
| What support was missing, or could have been better? | Guidance for deploying v4 on a chain Uniswap does not support (license note, `evm_version`, CREATE2 deployer, gas), a TypeScript StateLibrary for `extsload` reads, and an official `WrappedError` decoder. FEEDBACK.md "Suggestions". |
| Any additional feedback? | See https://github.com/DeSPELL-Admin/familiar/blob/main/FEEDBACK.md |
| Can we follow up with you about your feedback? | (the person submitting) |
| Terms of Service and Privacy Policy | (the person submitting) |
