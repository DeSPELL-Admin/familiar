# Familiar — Decision log

Decisions the team made in conversation that later work must follow. Ids are from the team's decision log
(`dec-YYYY-MM-DD-NNN`). A superseded decision stays listed with what replaced it. Issue ids are Linear (DES-615 is the
Familiar parent issue). Summaries are translated from Korean.

| Id | Date | Status | Decision | Why |
|---|---|---|---|---|
| dec-2026-12-02-004 | 12-02 | Confirmed | Enter ETHGlobal Agentic Markets with one new public repo targeting both the Hedera and Uniswap prizes, instead of building on the team's existing product | The Uniswap and Hedera "Smartest DeFi Agent" prizes fit best; rebuild the idea from scratch in the Building from Scratch track |
| dec-2026-12-02-010 | 12-02 | Confirmed | Tiers (0–3) move up and down automatically by record, but the user can change them at any time | How much is delegated is ultimately the owner's call, not only a scoring rule |
| dec-2026-12-02-011 | 12-02 | Confirmed | The project is named **Familiar**. Screens and README do not use "level up" or "learning" | The model is fixed and does not learn; only the delegated scope changes. A familiar is a spirit companion that helps its owner |
| dec-2026-12-02-013 | 12-02 | Confirmed | The agent permission levels are called **Tier** in the UI | Chosen from naming candidates in the second design round |
| dec-2026-12-02-014 | 12-02 | Confirmed | All UI text is English | Hackathon judges and users are English-speaking |
| dec-2026-12-03-020 | 12-03 | Confirmed | Reference price: the Hedera pool follows live Pyth; the Unichain pool keeps the fast mainnet-history replay | Satisfies Hedera's "real-time data (oracle price)" bonus while keeping fast agent-reaction scenes on Unichain. On Hedera the replayer updates Pyth on-chain each swap and swaps toward that price. The risk agent's `reference_price` is Pyth on Hedera and the replay source price on Unichain. Rejected: replay on both pools; replay with Pyth as market reference only |
| dec-2026-12-03-021 | 12-03 | Tentative | Advanced settings are preferences the agents consult and apply only when judged safe | Users without advanced settings run on the preset defaults. Whether this is in hackathon scope and the numeric "safe" bounds are not decided |
| dec-2026-12-03-022 | 12-03 | Confirmed | ERC-8004 identity is one agent wallet per user, registered on both chains | Lumen, Nyx and Kit results are kept under one identity, split by `tag1`. Reputation is written by a separate scorer wallet, not the identity owner. Rejected: one identity per agent |
| dec-2026-12-03-023 | 12-03 | Confirmed | The web UI is rebuilt in Next.js following the design mockups; mockup files are not committed | Building from Scratch forbids code made before the event; using designs as reference is allowed |
| dec-2026-12-03-024 | 12-03 | Superseded by -026, -027 | Agents run testnet deployments and on-chain tests with an injected key | Run deploys and tests within 72 hours without waiting for a human. Keys are never read or printed. Not for mainnet |
| dec-2026-12-03-025 | 12-03 | Confirmed | The agent LLM is Claude (Anthropic API) | One model provider for the agents' judgments |
| dec-2026-12-03-026 | 12-03 | Superseded by -027 | Deploy key lives in the macOS Keychain and is injected only at run time | Keep the key out of files and command lines |
| dec-2026-12-03-027 | 12-03 | Confirmed | Testnet deploys and tests use the team's injected key file, passed with `--env-file` to [`scripts/with-key.mjs`](../scripts/with-key.mjs), which hands it to the command as `DEPLOYER_PRIVATE_KEY` and masks it in output | The same key file is already used by the team's other projects; nothing extra for a human to register. Rejected: Keychain registration (-026), putting the deploy key in `.env.local` |
| dec-2026-12-03-030 | 12-03 | Confirmed | Testnet transfers up to 0.05 Unichain Sepolia ETH and 100 Hedera testnet HBAR in total need no per-transaction approval; each transaction is reported with chain, hash and amount | Testnet assets carry no money risk; deploys, seeding and test trades should not stall before the deadline |

## Rules that follow from these

- Never pass `--private-key` on a command line. Solidity scripts read `vm.envUint("DEPLOYER_PRIVATE_KEY")`.
- Mainnet transactions are out of scope.
- Numbers are computed by tools; the LLM only interprets and chooses.
- "Decision memory" (feeding past results back into the agents' decisions) is out of hackathon scope and listed as a
  next step (set on the parent issue on 12-02 together with -010 and -011).
