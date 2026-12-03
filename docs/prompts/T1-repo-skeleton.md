# Prompt: T1 — Repo skeleton (DES-815)

The task brief given to the coding agent that built this skeleton, translated from Korean. Local machine paths and
internal routing details are omitted.

## Goal

Create the repository skeleton exactly as the issue's five "done when" lines say:

- `contracts/` — Foundry.
- `server/` — one always-on Node program plus a Dockerfile that runs the same locally and on a GCP VM.
- `web/` — Next.js.
- `shared/` — common types for both chains' pool snapshots.
- `docs/` — plan and decision records.
- A README folder map and a `.env.example` with names only.

Details:

- pnpm workspace. One gate command at the root (`pnpm verify` = typecheck, lint, unit tests, `forge test`) for later
  workers. Run the same checks on pull requests with GitHub Actions.
- `.gitignore` covers at least `.env*`, `!.env.example`, `node_modules/`, Foundry `out/` and `cache/`, `.next/`.
- `docs/`: ETHGlobal rules ask for spec, prompt and plan files in the repo. Translate the planning documents into
  English Markdown (do not commit the HTML/CSS/JS design mockups). Summarize the Familiar decisions from the team's
  decision log.
- Later issues (contracts, replayer, agents, screens) run in parallel on this skeleton. Make folder boundaries clear and
  leave only empty slots; do not do those issues' work in advance.
- Include the team's key-injection script for testnet deployments and one README line on how to use it.

## Evidence of done

1. Fresh clone: `pnpm install --frozen-lockfile` succeeds.
2. `forge test` passes in `contracts/` with at least one test.
3. `pnpm verify` is green.
4. Dev servers: web at http://127.0.0.1:3401 (empty page), server at http://127.0.0.1:3402/health → 200.
5. `docker build` with `server/Dockerfile` succeeds and the container answers `/health` with 200.
6. README folder map, `.env.example` (names only), plan and decisions in `docs/`.

## Do not

Push to main directly, read secret files, commit design mockups, implement other issues, add AI co-author lines, or
deploy to the GCP VM (this issue stops at the Dockerfile).
