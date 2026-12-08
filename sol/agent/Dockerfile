# Familiar on Solana: the agent API (council, tiers, Memo log). Build from the repository root so sol/data, sol/devnet
# and sol/program are in context:
#   docker build -f sol/agent/Dockerfile -t familiar-sol-agent .
#   docker run --rm -p 3431:3431 --env-file <your env file> familiar-sol-agent
# Keys (agent key, model and CoinGecko keys, admin token) come only at run time; none is in the image.
FROM node:24.22.2-slim

RUN npm install -g pnpm@10.28.1 && npm cache clean --force

WORKDIR /app

# Install with the lockfile first so dependency layers are cached between code changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY sol/data/package.json sol/data/
COPY sol/devnet/package.json sol/devnet/
COPY sol/program/package.json sol/program/
COPY sol/agent/package.json sol/agent/
RUN pnpm install --frozen-lockfile --prod --filter @familiar/sol-agent...

COPY sol/data/ sol/data/
# sol/devnet: the devnet pool and stake pool records (deployments/) and their readers; read only, no keys.
COPY sol/devnet/src/ sol/devnet/src/
COPY sol/devnet/deployments/ sol/devnet/deployments/
# sol/program: the vault program's client and its RPC adapter (SOL_AGENT_PROGRAM=chain); the Rust program is not needed.
COPY sol/program/client/ sol/program/client/
COPY sol/agent/ sol/agent/

ENV NODE_ENV=production \
    SOL_AGENT_HOST=0.0.0.0 \
    SOL_AGENT_PORT=3431
EXPOSE 3431

# The named volumes take these folders' owner when first mounted: the samples (compose: sol_signals, which
# sol-sampler writes) and the state file (sol_agent_state, SOL_AGENT_STATE_DIR), which the agent writes.
RUN mkdir -p /data/signals /data/state && chown node:node /data/signals /data/state

USER node
WORKDIR /app/sol/agent
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3431/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
