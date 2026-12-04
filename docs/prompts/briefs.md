# Briefs per issue (T2–T15)

The brief each coding agent got with its issue, translated and shortened. Every brief also said: read the issue
(*done when*, plan, comments) first; follow the [standing rules](README.md#standing-rules-every-coding-agent-followed);
do not push to main, read secret files, commit design mockups, implement another issue, add AI co-author lines or send
mainnet transactions. T1 is in full in [T1-repo-skeleton.md](T1-repo-skeleton.md). Done-when lines per issue are in
[../issues.md](../issues.md).

## T2 — Contracts: limit-check library, FamiliarVault, FamiliarHook (DES-816)

- May change: `contracts/` (src, test). A money path, so the review loop is required.
- Testnet deploys belong to T3/T4; this issue stops at contracts and tests, with deploy scripts shaped like T3's.
- Evidence: each *done when* line as command output (Forge results for pass, revert, signature, expired); `pnpm verify`
  green.

## T3 — Unichain Sepolia deploy script, our pool, first liquidity (DES-817)

- Already there: the contracts (T2) and the deploy scripts (T4, `contracts/script/`: DeployV4 → DeployFamiliar →
  CreatePool → CreateVault, records in `contracts/deployments/<chainId>.json`). Unichain has Uniswap's own PoolManager,
  so DeployV4 only adds the test routers and tokens.
- Deploy order: factory → mine the hook salt with deployer = factory → `factory.deployHook(salt)` → a fixed-fee pool on
  `factory.hook()` → `createVault`.
- Rehearse on an Unichain Sepolia fork first (no sends). Broadcasts run through `with-key.mjs`; the agent prepares one
  command and a human runs it when a guard blocks the agent. Testnet allowance: 0.03 ETH.
- Evidence: Uniscan screenshots of the deploy transactions, pool and hook; the committed `1301.json`; a conclusion
  comment.

## T4 — Hedera: v4 deploy test (2 h) → our pool, else SaucerSwap V2 (DES-818)

- A 2-hour time box: does v4 (PoolManager and friends) run on Hedera testnet — transient storage, the CREATE2 hook
  address, the 24 KB size limit? Write the conclusion on the issue. If yes, our pool with the same scripts as T3; if
  not, a pool from the SaucerSwap V2 factory.
- Check whether sending HBAR to a MetaMask address creates a Hedera account (HIP-583).
- Work in a separate spike folder until the skeleton (T1) lands, then move the pool scripts into `contracts/script/`.
- Testnet allowance: the deploy account's HBAR; ask a human to top it up rather than using a faucet yourself.
- Evidence: conclusion comment with transaction hashes, HashScan screenshots, the pool address.

## T5 — Price replayer (DES-821)

- May change: the replayer module under `server/`, price types in `shared/` (announce first).
- A research agent was posting a comment on Pyth and price-history sources; start from the interface and replay engine
  without waiting, then align the source.
- Evidence: each *done when* line as command output or a screen; `pnpm verify` green.

## T6 — Collector, pool snapshot, wake check, queue (DES-825)

- Match the replayer (`server/src/replayer`), `shared/snapshot.ts`, and the agent council's meeting input. Read the
  cooldown from the contract.
- Pool addresses come from `contracts/deployments/<chainId>.json`; while empty, test with a fork, anvil or fake logs.
- The Hedera reference-price source was still undecided: keep that behind the shared `ReferencePrice` type.
- Evidence: a scene per *done when* line in the functional-test comment; review loop.

## T7 — Agent team: analysis, risk, decision, and the decision format (DES-819)

- May change: the agent modules under `server/` (Lumen, Nyx, Kit) and the decision types in `shared/` (announce
  first).
- The LLM is Claude (dec-2026-12-03-025). Until API credit arrives, test with a scripted model. Numbers are computed by
  tools; the LLM only interprets and chooses.
- Evidence: each *done when* line as command output or a screen; `pnpm verify` green.

## T8 — Permission check, executor, per-user agent wallets (DES-826)

- A money and key path: read the issue and dec-2026-12-03-022 (one agent wallet per user, same address on both chains)
  first; hard-to-undo choices (key derivation, storage) go to a human with a default.
- From T7: the executor owns the move encoding and the signature nonce. Vault ABI as in `contracts/src`.
- Sending gas to wallets is a testnet transfer and needs an allowance; fork and anvil tests are free.
- Evidence: a scene per *done when* line; review loop.

## T9 — HCS records: decision and ledger topic (DES-820)

- Testnet allowance: 5 HBAR (topic creation and messages).
- The deploy account was still a hollow account until T4's first transaction; build and test against a fake HCS port
  and recorded Mirror Node replies until then.
- Match the council's decision record and keep the message format in `shared/`, since the scorer and executor write
  tier changes to it. Check SDK chunking (`maxChunks`) and Hedera Agent Kit support in the official docs first.
- Evidence: a HashScan HCS message (including one chunked decision), the entry read back and joined from the Mirror
  Node; review loop.

## T10 — Scorer and tier ladder (DES-828)

- Already there: the vault's tier and who may change it (T2), the HCS `tier-change` entry (T9), the council's records
  (T7), the executor (T8), and replayed prices (T5, T6).
- ERC-8004 writes belong to T14 running in parallel: leave a port with a fake implementation and connect it once T14
  lands.
- Evidence: an anvil end-to-end test — decision → scored after the set time → up one tier on 4 of 5 (to the ceiling)
  → down one tier on a >1% loss → owner lowers in chat and raises by signature → the contract's tier and `by` match →
  `tier-change` written. Holds are recorded only. Review loop.

## T11 — User signature flow, EIP-712 and MetaMask (DES-829)

- Built on top of the screen ② branch; change only the signature slots there.
- Follow the signature mockup; list every difference in the functional test.
- Already there: the EIP-712 format (T2) and the executor's `/signatures` and `/executions` routes (T8).
- Evidence: anvil end to end — over-limit decision → signature card with its deadline → test wallet signs in MetaMask
  (Playwright) → executed → hook passes; reduced move, rejection and expiry; raising the tier on the same card; both
  chains. Review loop.

## T12 — Screen ①: create vault (DES-827)

- May change: `web/` screen ①. Follow the mockups but write the screen from scratch in Next.js (dec-2026-12-03-023).
- Until the contract ABI exists, use a placeholder interface; the deposit transaction comes after T2/T3.
- A new screen, so a human checks it before merge.

## T13 — Screen ②: chat, decision meeting, ledger (DES-830)

- Built on screen ①'s branch. Follow mockups ③④⑤; things the mockups lack (setting the tier directly) get a default
  and a line under "differences from the mockup".
- Real data: the HCS topic already holds demo entries; the server serves `GET /hcs/vault`. Until the scorer's tier API
  lands, use a fake port.
- Evidence: the real screen beside the mockups at 1440 px — an expanded meeting, setting the tier directly, the ledger's
  alone/signed filter, the HashScan topic link. Review loop.

## T14 — ERC-8004 identity and reputation, both chains (DES-831)

- Research result: Hedera testnet has the official v2.0.0 registries; Unichain Sepolia has none, so deploy the
  reference implementation there.
- Already there: the executor registers each owner's agent wallet once per chain. Add registry settings, the Unichain
  deploy, and reputation (`giveFeedback`).
- Reputation is written by the scorer wallet (an owner or operator cannot rate its own agent): `tag1` = Lumen, Nyx or
  Kit, `tag2` = vault address, `feedbackURI` = the HCS record, `feedbackHash` = the snapshot hash.
- Testnet allowance: 0.01 ETH, 5 HBAR. Evidence: one identity and one reputation entry per chain on the explorers.

## T15 — Submission (DES-832)

- README: one-line pitch, architecture diagram, the decision formula from T7 verbatim, what replayed trades are, where
  keys live (server environment, names only), next steps, where and how AI was used, "design and planning before the
  event, code during it", known limits, links to the v4 code lines. Leave deploy addresses, transaction links and
  screenshots as `TBD after deploy` and list them on the issue.
- FEEDBACK.md for Uniswap from what actually happened in T2–T4.
- `docs/`: plan, decisions, prompts.
- A 3-minute video script in English, recorded by a human (no TTS or AI voice), saying on screen that the replayer's
  30× is not video speed-up.
- Drafts for the ETHGlobal submission form and the Uniswap feedback form. Submitting and making the repo public are
  human steps.
