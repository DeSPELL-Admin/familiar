# Prompts

How the coding agents that wrote this repository were briefed. ETHGlobal asks for prompt files in the repository, so
the briefs are kept here, translated from Korean. Local machine paths, terminal ids and internal routing are omitted.

## How a piece of work was handed to an agent

1. **The issue is the spec.** Every piece of work was one Linear issue (T1–T15 = DES-815–DES-832, parent DES-615),
   written by a human before or during the event with four parts: *done when* (what a user does and sees), *plan*
   (links to the planning document and design mockups), *why*, and *functional test*. The English work breakdown is
   [../issues.md](../issues.md).
2. **A short brief** told one agent which issue to take, which folders it may change, which teammates' folders to stay
   out of, its testnet spending allowance, the evidence of done, and what it must not do. [briefs.md](briefs.md) has
   one per issue; [T1-repo-skeleton.md](T1-repo-skeleton.md) is the first one in full.
3. **Standing rules** applied to every brief (below).
4. **Review.** Changes to money paths (vault, limit check, hook, executor, keys) and most others were reviewed by a
   second model before the pull request; the reviewer got only the range, the issue and the evidence command, not the
   author's opinion. Merges were approved by a human, pinned to a commit.

## Standing rules every coding agent followed

- One worktree and one issue per agent. Read the issue, its comments and the plan first.
- Numbers are computed by tools; the LLM only interprets and chooses.
- Never read secret files, never print keys, never pass `--private-key` on a command line. Testnet deploys go through
  [`scripts/with-key.mjs`](../../scripts/with-key.mjs) (decision dec-2026-12-03-027). No mainnet transactions.
- Testnet spending only within the allowance a human set (dec-2026-12-03-030), reported per transaction.
- Do not commit the pre-event design mockups; screens are rebuilt in Next.js (dec-2026-12-03-023).
- Never describe a Tier change as the agents getting smarter or growing; only the delegated scope changes (dec-2026-12-02-011). All UI text is English (dec-2026-12-02-014).
- Commit messages, code comments and docs in English. No AI co-author lines in commits.
- Decisions that are hard to undo (mainnet, keys, accounts, going public, submitting, scope changes) go back to a
  human. Reversible choices are made with a default and written in the issue for later confirmation.
- Done means evidence: a functional-test comment on the issue with screenshots or command output for each *done
  when* line, and `pnpm verify` green.

## The agents' own prompts at run time

The prompts the agent council (Lumen, Nyx, Kit) runs with are code, not briefs:
[`server/src/agents/prompts.ts`](../../server/src/agents/prompts.ts).
