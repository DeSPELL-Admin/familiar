# Demo video script (3 minutes)

Familiar on Solana, for the Superteam × CoinGecko "Long Tail" hackathon (Trading track). Under 3:00.

Numbers in `‹angle quotes›` are read off the screen at recording time. Do not use sample numbers from the designs or
from this file: every number in the video must be the one the app shows while recording, with its tag (Devnet, Mainnet
data, Paper). Screen names follow the app: **Start**, **New vault**, **Council** (the vault screen), **Sign**,
**Track record**.

## Before recording

- [x] The `familiar_vault` program is on devnet (`9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y`, in `sol/README.md`).
- [ ] The agent and the web app read and sign against that program (not the in-memory demo vault), and New vault
      sends real Phantom signatures (today they are simulated).
- [ ] The agent scores with sol/data (not the demo tables) and reads our devnet stake pool's ratio (without it, it
      never stakes, so scene 1:45 has no JitoSOL to show).
- [ ] The agent runs with `SOL_AGENT_MODEL=claude` (the default is scripted answers).
- [ ] The price-follow bot has been running on devnet (not dry run) so our pool sits on the CoinGecko price.
- [ ] The agent has run meetings long enough to have Memo log entries and a few scored results per job.
- [ ] Phantom on devnet, with a funded test wallet. A clean browser profile, 1440 wide, dark.
- [ ] The Track record screen is built and shows the same vault.
- [ ] Optional: a CoinGecko Analyst key on the agent, so markout covers more than the last ten minutes of trades.

## Scenes

| Time | Screen | Show | Say |
|---|---|---|---|
| 0:00–0:15 | **Start** | The three characters, "Connect Phantom", "Data provided by CoinGecko" at the bottom | "LP positions need care around the clock. Familiar gives that job to three AI agents, but only as much freedom as they have earned, and a Solana program enforces the limit." |
| 0:15–0:30 | **New vault**: pool card | Lumen's card: Orca's main SOL/USDC pool on mainnet (`‹24h volume›`, `‹fee APR estimate›`, Mainnet data) and our devnet pool `J4oN…Qv5Y` (Devnet) | "Scores come from CoinGecko's data on Orca's busiest mainnet SOL/USDC pool. Trades run on our own devnet pool, which a bot keeps on the CoinGecko price." |
| 0:30–0:45 | **New vault**: range, token check | The 30-day backtest range card; Nyx's token safety check (mint and freeze authority per token, pass) | "The range is backtested on 30 days of CoinGecko candles. Before every vault and every meeting, Nyx checks who can still mint or freeze each token." |
| 0:45–1:00 | **New vault**: autonomy, Phantom | Per-job autonomy (LP, LP hedge paper, Rebalance, LST) with caps; Phantom ① Create vault ② Deposit; "Vault is live" | "Each job gets its own tier and the owner's cap. Two signatures: the program records the rules, and the position NFT goes to the vault, not to the agent." |
| 1:00–1:20 | **Council**: wake and facts | Why it met (`‹reason on screen: a signal, the schedule, or the owner's question›`), the reference chip "CoinGecko ref · `‹age›`", funding from CoinGecko derivatives, the guard (`‹devnet pool vs reference gap›`) | ‹If a derivatives signal woke it:› "CoinGecko derivatives woke the council: open interest jumped." ‹Otherwise:› "The owner asks; the council reads CoinGecko first." Then: "Signals only make it more careful; they never raise a limit." |
| 1:20–1:45 | **Council**: score table | The `move_economics` table: Hold and three move candidates with fees, LVR, cost, score, the bar, the pick (`‹pick›`) | "Every number here comes from a tool, never from the model. A move has to beat holding by more than twice its cost, and by at least 0.1% of the vault. ‹If the pick is Hold:› Today it does not pay, so the council holds." |
| 1:45–2:00 | **Council**: hedge and LST | The paper hedge line under the LP (`‹short size›`, Paper) and, if the LST job staked, idle SOL into test JitoSOL (`‹amount›`, Devnet), the Memo log link opening Solana Explorer | "The hedge is paper: sized and scored, never sent. ‹If it staked:› Idle SOL goes into our devnet stake pool. Every meeting is written to a Memo on devnet." |
| 2:00–2:25 | **Sign** | A move over the tier (or a narrower width): Nyx objects, the red line "Without your signature the program rejects: OverTierLimit / WidthNeedsOwner", Phantom's simulation, then sign | "Over its tier the agent cannot act. It asks, and the program itself rejects the transaction without the owner's signature." |
| 2:25–2:50 | **Track record** | Tier per job over time, each job against its baseline (`‹wins / scored›`), expected vs realized LVR (markout, estimate), the paper hedge's P&L | "Each job earns its tier on its own record: four wins in the last five to go up, one loss over 1% to go down." |
| 2:50–3:00 | **Start** or README | The tags legend (Devnet, Mainnet data, Paper) and "Data provided by CoinGecko" | "Real devnet transactions, mainnet data from CoinGecko, paper where nothing is sent. The code is open; the README runs it." |

## Notes for the edit

- Keep every tag visible when a number is on screen; do not crop the source chips.
- If a scene's live value differs from what the line says (for example the council moves instead of holding), change
  the line, not the screen.
- Leave out: mainnet transactions, real perp orders (none exist), the Ethereum version.
