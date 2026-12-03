# Familiar server image. Build from the repository root so the workspace (shared/) is in context:
#   docker build -f server/Dockerfile -t familiar-server .
#   docker run --rm -p 3402:3402 --env-file <your env file> familiar-server
# The same image runs locally and on the GCP VM.
FROM node:24.22.2-slim

RUN npm install -g pnpm@10.28.1 && npm cache clean --force

WORKDIR /app

# Install with the lockfile first so dependency layers are cached between code changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/
COPY server/package.json server/
RUN pnpm install --frozen-lockfile --prod --filter @familiar/server...

COPY shared/ shared/
COPY server/ server/

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3402
EXPOSE 3402

USER node
WORKDIR /app/server
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "src/healthcheck.ts"]
CMD ["node", "src/index.ts"]
