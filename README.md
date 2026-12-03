# Familiar

An agent council that manages a Uniswap v4 concentrated-liquidity vault on Unichain Sepolia and Hedera Testnet.

Built for ETHGlobal Agentic Markets (Building from Scratch).

Agents earn autonomy by results: the share of the vault they may move alone grows with a good record and shrinks after a
bad one, a Uniswap v4 hook enforces that limit on-chain, and anything above it needs the owner's signature. See
[docs/plan.md](docs/plan.md).

## Folder map

| Path | What lives there | Runs on |
|---|---|---|
| [`contracts/`](contracts/) | Foundry project: FamiliarVault, FamiliarHook, the shared limit-check library, deploy scripts | Unichain Sepolia (1301), Hedera Testnet (296) |
| [`server/`](server/) | One always-on Node program: collector, pool snapshots, wake checks, agent council, executor, scorer, price replayer. HTTP API (`/health`) | Docker, locally and on a GCP VM |
| [`web/`](web/) | Next.js app: vaults, chat with the council, signature cards, ledger | Vercel |
| [`shared/`](shared/) | TypeScript types and constants used by server and web: chains and the chain-agnostic `PoolSnapshot` | Imported as `@familiar/shared` |
| [`docs/`](docs/) | Plan, work breakdown, decision log, agent prompts | — |
| [`scripts/`](scripts/) | Repo tooling, e.g. `with-key.mjs` for testnet deploys | Local |
| `.github/workflows/` | CI: `pnpm verify` and a server image `/health` check on every PR | GitHub Actions |

## Requirements

- Node 24 (`.nvmrc`), pnpm 10 (`corepack enable` or `npm i -g pnpm@10`)
- Foundry (`forge`)
- Docker (for the server image)

## Quick start

```sh
pnpm install --frozen-lockfile   # also installs Solidity deps (forge-std) for contracts/
pnpm dev                         # web http://127.0.0.1:3401 · server http://127.0.0.1:3402/health
```

Environment variables are listed by name in [`.env.example`](.env.example). Put server values in `.env.local` at the
repository root and `NEXT_PUBLIC_*` values in `web/.env.local`; both are gitignored.

## Checks

| Command | Does |
|---|---|
| `pnpm verify` | The gate: Biome lint + `forge fmt --check`, typecheck, unit tests (`node --test`, `forge test`), builds |
| `pnpm test` | Unit tests in every package, including `forge test` |
| `pnpm format` | Apply Biome and `forge fmt` |
| `pnpm docker:server` | Build the server image |

## Server image

The same image runs locally and on the VM. Build from the repository root so `shared/` is in the context:

```sh
docker build -f server/Dockerfile -t familiar-server .
docker run --rm -p 3402:3402 --env-file .env.local familiar-server
curl http://127.0.0.1:3402/health
```

## Testnet deploys

The deploy key is never stored in this repo or passed as an argument. Run deploy commands through
[`scripts/with-key.mjs`](scripts/with-key.mjs), which reads the team's injected key file and hands the key to the
command as `DEPLOYER_PRIVATE_KEY` (masked in output; nothing else from the key file reaches the command). Load the
project env first so Forge can resolve RPC URLs. From `contracts/`:
`node --env-file=../.env.local --env-file=<team key file> ../scripts/with-key.mjs -- forge script <script> --rpc-url unichain_sepolia --broadcast`.
