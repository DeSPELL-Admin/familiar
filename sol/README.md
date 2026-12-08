# Familiar on Solana

The Solana version of Familiar, built for the Superteam × CoinGecko "Long Tail" hackathon (Trading track).
It is a new, separate part of this repository, started on 2026-12-08. The Ethereum/Hedera version above it is unchanged.

| Folder | Package | What it is |
|---|---|---|
| `sol/program` | `@familiar/sol-program` | Anchor vault program (vault PDA, per-job tier limits, owner-only withdrawals, Orca Whirlpool and SPL Stake Pool CPI) |
| `sol/data` | `@familiar/sol-data` | CoinGecko data layer and scoring: pool trades, OHLCV, derivatives, token info, 30-day range backtest on mainnet pool candles, markout LVR on trades, token safety check (mint and freeze authorities read on chain), outside signals that wake the council (open interest, funding, volatility) |
| `sol/devnet` | `@familiar/sol-devnet` | Devnet setup: test USDC, our Orca Whirlpool pool, price-follow bot, test stake pool |
| `sol/agent` | `@familiar/sol-agent` | The council: meetings, per-job tiers, executor, Memo log, HTTP API for the web app |
| `sol/web` | `@familiar/sol-web` | Next.js app with Phantom |

Devnet only. No mainnet transactions. Mainnet numbers come from CoinGecko data and are labelled "Mainnet data".
