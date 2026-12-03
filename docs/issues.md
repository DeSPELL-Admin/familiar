# Familiar — Work breakdown

> English translation of the issue breakdown written before the event (Korean original). Each item became one Linear
> issue under the parent DES-615 (T1 = DES-815). Each issue is sized for one pull request and one functional-test
> comment. "Done when" lines double as the evidence an agent worker must show before review.

## Critical path

T1 skeleton → T2 contracts → T3 Unichain deploy → T6 collector → T8 executor → T11 signature flow → T13 screens ② →
T15 submission. A blocked worker on this path is unblocked before anything else.

## Cut order if late

1. T14 ERC-8004
2. The cross-pool move scene (originally a bonus)
3. Hedera v4 → replace with a SaucerSwap V2 pool (T4)
4. Ledger filters and charts (T13)

## Human-only tasks

- 12-03: LLM API key, Hedera testnet account, server secrets.
- 12-03 evening: run the Unichain deployment (T3) and the Hedera deployment test (T4).
- 12-05: run the Hedera production deployment.
- Before 12-07 02:00 KST: make the repo public, submit to ETHGlobal.

(Later decision dec-2026-12-03-024/-027: agents run testnet deployments with an injected key; see
[decisions.md](decisions.md).)

## Issues

| Id | Title | When | Depends on | Done when | Functional test |
|---|---|---|---|---|---|
| T1 | Repo skeleton: contracts, server, web in one repo | 12-03 AM | — | Clone, install and start dev servers: an empty web app and server come up. `forge test` runs, and the shared types for both chains' snapshots live in one place. README has a folder map; `.env.example` exists | Terminal: install, tests, dev servers running |
| T2 | Contracts: limit-check library, FamiliarVault, FamiliarHook | 12-03 | T1 | In-limit range moves pass; exceeding tier share, move width or cooldown reverts (vault and hook share one library). With the user's EIP-712 signature within its deadline an over-limit move passes; after the deadline it fails. Withdrawals go only to the vault owner; the agent wallet cannot withdraw or raise the tier. The vault has a pool-adapter slot with only the v4 adapter implemented; the hook has a fixed fee and no admin functions | Forge results for pass, revert, signature, expired |
| T3 | Unichain Sepolia deploy script, our pool, first liquidity | 12-03 evening | T2 | One command deploys test tokens, contracts, the FamiliarHook pool and first liquidity. The explorer shows the pool id and hook address, and addresses are saved to a config file | Uniscan deployment transactions and pool |
| T4 | Hedera: v4 deploy test (2 h) → our pool, else SaucerSwap V2 | 12-03 test, 12-05 deploy | T2 | Within 2 hours, record on the issue whether v4 deploys to Hedera testnet (transient storage, CREATE2 hook address, 24 KB). If yes, our pool via the T3 script; if not, a pool via the SaucerSwap V2 factory. Check whether sending HBAR to a MetaMask address creates an account (HIP-583) | HashScan deployment and conclusion comment |
| T5 | Price replayer | 12-04 AM | T3, T4 | With the replayer on, pool prices follow a day of mainnet history at demo speed (1 min → 2 s). The price source and the fact that trades are replays are in the README | Chart of mainnet price over our pool price |
| T6 | Collector, pool snapshot, wake check, queue | 12-04 | T3 | Within a minute of a swap, that pool's snapshot (same shape + hash) updates; one PoolManager log subscription per chain. Wakes on near-edge, out-of-range, 2× volume/volatility and routine checks; signals ignored during cooldown are logged. Woken vaults are queued, out-of-range first | Wake log (reasons, ignored signals) |
| T7 | Agent team: analysis, risk, decision, and the decision format | 12-03 PM – 12-04 | T1 | Given a fake snapshot, analysis proposes, risk objects, and decision emits one JSON decision (move/hold, new range, reasons). Same pool and snapshot → analysis runs once and is shared. User questions are answered by the decision agent only; action requests open a meeting. Receives preset and chosen width and keeps the width when moving | Meeting record (three agents and the final decision) |
| T8 | Permission check, executor, per-user agent wallets | 12-04 PM – 12-05 | T2, T7 | In-limit decisions are sent by that user's agent wallet and pass on-chain (both chains). Out-of-limit decisions are not sent; a signature request is created. Agent wallets differ per user and share one address across chains. The LLM never sees keys | In-limit execution links (Unichain, Hedera) |
| T9 | HCS records: decision and ledger topic | 12-04 | T1 | Each decision's input hash, three agents' reasons, action and tier form one HCS message visible on HashScan. The server reads them back from the Mirror Node as ledger data | HashScan HCS message |
| T10 | Scorer and tier ladder | 12-05 | T8, T9 | After a set time, score against "had we held"; "hold" decisions are recorded but not scored. Tier rises when conditions are met and drops at once on a >1% loss. The user can set the tier any time: lowering by one chat line, raising by signature. Tier values are written to both chains' contracts and to HCS | Tier going up and down |
| T11 | User signature flow (EIP-712, MetaMask) | 12-05 | T8 | An out-of-limit decision shows a signature card; signing in MetaMask executes it and the hook passes it. Executing a reduced proposal, rejection and expiry are shown too. Same flow on both chains | Signature card → MetaMask → execution → hook pass |
| T12 | Screen ①: create vault — preset, range in chat, deposit | 12-04 PM – 12-05 | T3, T7 | Pick a pool and a preset (default Normal) on the first screen. Pick the width on the chat range card over a 7-day price histogram (default Normal ±5%), also by words. Depositing with MetaMask creates the vault and moves to the chat | Side by side with design ① and ② |
| T13 | Screen ②: chat, decision meeting, ledger | 12-05 PM – 12-06 | T10, T11 | Expanding a meeting in the chat shows the three agents' reasons. The ledger shows tier, alone/signed filters, and HCS and 8004 links with real data | Side by side with designs ③ ④ ⑤ |
| T14 | ERC-8004 identity and reputation (both chains) | 12-05 PM | T10 | One script puts identity and reputation registries (or uses existing ones) and one agent identity on both chains. Each scoring result leaves one reputation line (vault address tag, evidence = HCS record) | Explorer reputation records |
| T15 | Submission: README, FEEDBACK.md, 3-minute video, forms | 12-06 | T13 | README has the architecture diagram, replayed trades, key custody (server env), and the product's next step (vault checks on existing pools). Uniswap's FEEDBACK.md and README code lines. 3-minute video and form drafts; making public and submitting is human | README first screen and video link |
