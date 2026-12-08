# Familiar on Solana

The Solana version of Familiar, built for the Superteam × CoinGecko "Long Tail" hackathon (Trading track).
It is a new, separate part of this repository, started on 2026-12-08. The Ethereum/Hedera version above it is unchanged.

| Folder | Package | What it is |
|---|---|---|
| `sol/program` | `@familiar/sol-program` | Anchor vault program (vault PDA, per-job tier limits, owner-only withdrawals, Orca Whirlpool and SPL Stake Pool CPI) |
| `sol/data` | `@familiar/sol-data` | CoinGecko data layer and scoring: pool trades, OHLCV, derivatives, token info, 30-day range backtest on mainnet pool candles, markout LVR on trades, token safety check (mint and freeze authorities read on chain) |
| `sol/devnet` | `@familiar/sol-devnet` | Devnet setup: test USDC, our Orca Whirlpool pool, price-follow bot, test stake pool |
| `sol/agent` | `@familiar/sol-agent` | The council: meetings, per-job tiers, executor, Memo log, HTTP API for the web app |
| `sol/web` | `@familiar/sol-web` | Next.js app with Phantom |

Devnet only. No mainnet transactions. Mainnet numbers come from CoinGecko data and are labelled "Mainnet data".

## Deploy

The three services run as their own Docker compose project, `familiar-sol` ([`deploy/compose.yaml`](deploy/compose.yaml)),
on the same GCP VM (e2-medium, 4 GB) as the Ethereum app ([`../deploy/compose.yaml`](../deploy/compose.yaml), project
`familiar`). Names and ports do not overlap, and deploying either project never touches the other's containers.

| Service | Image (Dockerfile) | Port | Memory limit | Health |
|---|---|---|---|---|
| `sol-agent` | `familiar-sol-agent` ([`agent/Dockerfile`](agent/Dockerfile)) | 3431 | 384 MB | `GET /health` |
| `sol-web` | `familiar-sol-web` ([`web/Dockerfile`](web/Dockerfile), Next.js standalone) | 3411 | 384 MB | `GET /` |
| `sol-bot` | `familiar-sol-bot` ([`devnet/Dockerfile`](devnet/Dockerfile)) | 3432 (inside the container) | 256 MB | `GET /health` (last tick fresh) |

Ethereum uses 3401 (web), 3402 (server) and 80/443 (Caddy). Measured locally the three sol services use about 220 MB
together at rest.

**How the web app reaches the agent.** The same way as the Ethereum app: the browser only calls the web app.
`/api/agent/...` ([`web/lib/agent-proxy.ts`](web/lib/agent-proxy.ts)) passes the agent's reads on to `SOL_AGENT_URL`
over the compose network, and its two writes (`POST vaults/<vault>/meetings`, `POST signatures/<id>`) with
`SOL_AGENT_ADMIN_TOKEN` added on the server, so the token never reaches the browser. A write first has to pass the
owner check (the vault owner's wallet signature, which DES-972 plugs in with `useOwnerCheck`); until then every write
is refused with 501, whatever the env holds. A meeting may take minutes with Claude, so the web waits up to 5 minutes
for it. The agent is not exposed to the internet. In front, the Ethereum Caddy serves the Solana site at
`SOL_SITE_ADDRESS` ([`../deploy/Caddyfile`](../deploy/Caddyfile)):
`/health` goes to the agent, everything else to the web app. [`deploy/compose.vm.yaml`](deploy/compose.vm.yaml) puts
`sol-web` and `sol-agent` on the Ethereum project's network so Caddy can reach them.

```sh
# Local (or the VM before DNS): agent on 127.0.0.1:3431, web on 127.0.0.1:3411, the bot in dry run
docker compose -f sol/deploy/compose.yaml up -d --build
# 3411 or 3431 taken by a dev server: SOL_WEB_HOST_PORT=3413 SOL_AGENT_HOST_PORT=3433 docker compose ...

# The VM, behind the Ethereum Caddy (the Ethereum app must be up: it owns the network)
docker compose -f sol/deploy/compose.yaml -f sol/deploy/compose.vm.yaml up -d --build
```

Building on the VM: `next build` for the web image needs about 1 GB on its own. Build one image at a time there
(`COMPOSE_PARALLEL_LIMIT=1`) so it does not squeeze the running Ethereum app.

**The bot.** Without a key it runs in dry run (`SOL_BOT_DRY_RUN=true` in
[`deploy/sol-settings.env`](deploy/sol-settings.env)): it reads our devnet pool and CoinGecko every 10 s and logs the
swap it would make, sending nothing. It swaps only when the VM's bot env file sets `SOL_BOT_DRY_RUN=false` and a key.
The tick log is on the `sol_bot_logs` volume. `/health` turns 503 when no tick has finished for three intervals or the
last six all failed; past twice that the bot exits and `restart: unless-stopped` starts it again (compose does not
restart a container only for being unhealthy).

**The agent's state is in memory** (meetings, signature requests, tier history: the demo vault until the program
client, DES-961). A redeploy or restart of `sol-agent` starts it empty, so an open signature request is gone after one.

### Environment

Non-secret settings are committed in [`deploy/sol-settings.env`](deploy/sol-settings.env); compose loads it first,
then the VM's secret files, which win. Names only below; values never go in the repository.

| Name | Service | What it is | Default |
|---|---|---|---|
| `SOL_AGENT_DATA` | agent | `coingecko` (sol/data) or `demo` | `coingecko` (settings file) |
| `SOL_AGENT_MODEL` | agent | `claude` or `scripted` (no model calls) | `scripted` (settings file) |
| `SOL_AGENT_CLUSTER` | agent | `devnet` (never mainnet) | `devnet` |
| `SOL_AGENT_ADMIN_TOKEN` | agent, web | Turns the agent's writes on; the web adds it to its two writes | unset = read-only |
| `ANTHROPIC_API_KEY` | agent | For `SOL_AGENT_MODEL=claude` | unset |
| `SOL_AGENT_PRIVATE_KEY` | agent | Agent fee payer for the Memo log (base58, 64 bytes) | unset = Memo log off-chain |
| `SOL_AGENT_RPC_URL`, `SOL_AGENT_WS_URL` | agent | Devnet RPC for the Memo log (on-chain only with an RPC and `SOL_AGENT_PRIVATE_KEY`) | `SOLANA_DEVNET_RPC_URL` |
| `COINGECKO_API_KEY`, `COINGECKO_PLAN` | agent, bot | CoinGecko key and plan | unset = keyless public API |
| `SOL_AGENT_URL` | web | Where `/api/agent` sends requests | `http://sol-agent:3431` (compose) |
| `NEXT_PUBLIC_SOLANA_RPC` | web | Browser RPC. Read at build time (Next inlines it), so set it when building | public devnet |
| `SOL_BOT_DRY_RUN` | bot | `true` reads only; `false` swaps | `true` (settings file) |
| `SOLANA_PRIVATE_KEY` | bot | Bot key (base58, 64 bytes); the pool authority in `devnet/deployments/devnet.json` | unset (dry run needs none) |
| `SOLANA_DEVNET_RPC_URL`, `SOLANA_DEVNET_WS_URL` | bot, agent | Devnet RPC | `https://api.devnet.solana.com` (settings file) |
| `SOL_SITE_ADDRESS` | Ethereum Caddy | The Solana site's domain, in `~/familiar/site.env` | unset = `http://sol.localhost` only |

### What a person puts on the VM

| Where | What | When |
|---|---|---|
| DNS (Cloudflare) | An A record for the Solana site (for example `sol.familiar.despell.io`) to the VM's IP | Before HTTPS |
| `~/familiar/site.env` | `SOL_SITE_ADDRESS=<that domain>`, then recreate the Ethereum Caddy so it reads it (`docker compose -f deploy/compose.yaml up -d caddy`) | After DNS |
| `~/familiar/sol-agent.env` (chmod 600) | `SOL_AGENT_ADMIN_TOKEN`, and when wanted `ANTHROPIC_API_KEY` with `SOL_AGENT_MODEL=claude`, `SOL_AGENT_PRIVATE_KEY`, `COINGECKO_API_KEY`/`COINGECKO_PLAN` | Before the first deploy (all optional; without them the agent is read-only, scripted, Memo off-chain, keyless) |
| `~/familiar/sol-web.env` (chmod 600) | `SOL_AGENT_ADMIN_TOKEN` (the same value as the agent's), for the web's writes. They also need the owner check (DES-972); without it they stay refused | With DES-972 |
| `~/familiar/sol-bot.env` (chmod 600) | `SOLANA_PRIVATE_KEY` (the pool authority) and `SOL_BOT_DRY_RUN=false` | When the bot may swap on devnet (it spends devnet SOL) |
