# Familiar web image (Next.js standalone). Build from the repository root so the workspace (shared/) is in context:
#   docker build -f web/Dockerfile -t familiar-web .
#   docker run --rm -p 3401:3401 -e SERVER_URL=http://<server>:3402 familiar-web
# SERVER_URL is read at run time by the /api routes; nothing secret is baked into the image.
FROM node:24.22.2-slim AS build

RUN npm install -g pnpm@10.28.1 && npm cache clean --force

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Install with the lockfile first so dependency layers are cached between code changes.
# The root package is included for TypeScript, which `next build` uses to type-check.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --filter familiar --filter @familiar/web...

COPY tsconfig.base.json ./
COPY shared/ shared/
COPY web/ web/
RUN pnpm --filter @familiar/web build

FROM node:24.22.2-slim

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3401

# output: "standalone" traces from the workspace root, so the server lands at web/server.js.
COPY --from=build --chown=node:node /app/web/.next/standalone ./
COPY --from=build --chown=node:node /app/web/.next/static ./web/.next/static

USER node
EXPOSE 3401
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3401/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "web/server.js"]
