# Familiar on Solana: the web app (Next.js standalone). Build from the repository root:
#   docker build -f sol/web/Dockerfile -t familiar-sol-web .
#   docker run --rm -p 3411:3411 -e SOL_AGENT_URL=http://<agent>:3431 familiar-sol-web
# SOL_AGENT_URL is read at run time by /api/agent; nothing secret is baked into the image.
FROM node:24.22.2-slim AS build

RUN npm install -g pnpm@10.28.1 && npm cache clean --force

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# The root package is included for TypeScript, which `next build` uses to type-check.
# Workspace packages the web uses: sol/program (familiar_vault IDL, PDAs, error names), sol/agent (API types, and the short tool-error words)
# and sol/data (a dependency of sol/agent, so its manifest is needed for the install).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY sol/data/package.json sol/data/
COPY sol/agent/package.json sol/agent/
COPY sol/program/package.json sol/program/
COPY sol/web/package.json sol/web/
RUN pnpm install --frozen-lockfile --filter familiar --filter @familiar/sol-web...

COPY tsconfig.base.json ./
COPY sol/program/client/ sol/program/client/
# scripts/local-vault.ts (type-checked with the app) reuses the program tests' Orca helpers.
COPY sol/program/tests/support.ts sol/program/tests/
COPY sol/agent/src/types.ts sol/agent/src/
# The short words for a meeting's tool errors (DES-1073): the page shortens a stored meeting's when it shows it.
COPY sol/agent/src/tool-errors.ts sol/agent/src/
COPY sol/web/ sol/web/
RUN pnpm --filter @familiar/sol-web build

FROM node:24.22.2-slim

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3411

# output: "standalone" traces from the workspace root, so the server lands at sol/web/server.js.
COPY --from=build --chown=node:node /app/sol/web/.next/standalone ./
COPY --from=build --chown=node:node /app/sol/web/.next/static ./sol/web/.next/static
COPY --from=build --chown=node:node /app/sol/web/public ./sol/web/public

USER node
EXPOSE 3411
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3411/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "sol/web/server.js"]
