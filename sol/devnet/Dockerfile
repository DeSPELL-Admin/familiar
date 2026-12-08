# Familiar on Solana: the devnet price-follow bot. Build from the repository root:
#   docker build -f sol/devnet/Dockerfile -t familiar-sol-bot .
#   docker run --rm -e SOL_BOT_DRY_RUN=true familiar-sol-bot                    # reads only, no key
#   docker run --rm --env-file <your env file> familiar-sol-bot                  # swaps with SOLANA_PRIVATE_KEY
# The key comes only at run time; it is never in the image. The pool's address is the committed
# sol/devnet/deployments/devnet.json.
FROM node:24.22.2-slim

RUN npm install -g pnpm@10.28.1 && npm cache clean --force

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY sol/devnet/package.json sol/devnet/
RUN pnpm install --frozen-lockfile --prod --filter @familiar/sol-devnet...

COPY sol/devnet/ sol/devnet/
# The tick log (read by GET /drift) lives here; compose mounts a volume so it survives restarts.
RUN mkdir -p sol/devnet/logs && chown node:node sol/devnet/logs

ENV NODE_ENV=production
EXPOSE 3432

USER node
WORKDIR /app/sol/devnet
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3432/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/bot.ts", "--cluster", "devnet", "--http", "3432"]
