# @familiar/sol-agent

The Solana council (DES-965): Lumen, Nyx and Kit meet over one vault. They decide each job on its own (LP move,
rebalance, paper hedge, LST) under that job's Tier. Inside the Tier the agent key sends the program instruction.
Over it, the owner gets a signature request. Each meeting and each Tier change is logged as a Memo transaction.

```
pnpm -C sol/agent test             # unit tests on in-memory fakes and sol/data's recorded CoinGecko answers
pnpm -C sol/agent test:validator   # a local solana-test-validator (ports 8931/8932/9931/8031/8300-8330):
                                   # two meetings, one Tier up, one Tier down, every Memo read back from the chain
pnpm -C sol/agent dev              # HTTP API on 127.0.0.1:3431 (settings: SOL_AGENT_* in the root env example)
```

## How a meeting runs

1. Read the vault. Take in newly scored results: a job's Tier goes up when 4 of its last 5 results beat that job's
   baseline, and drops one step at once after a loss over 1%. It never goes above the owner's cap. An owner's change
   restarts that job's count.
2. Safety: mint and freeze authority of USDC, JitoSOL and SOL. "unknown" counts as live. A known issuer's authority
   (Circle on USDC, the stake pool on JitoSOL) passes only while it stays as expected. Also checks that the
   CoinGecko reference is at most 120 s old.
3. Tools fill a facts table. Agents cite facts as `{F3}` and never write digits; an answer that does falls back to
   cautious rules. Every fact keeps its source, provider and fetch time for the screen's tags.
4. Formula gates per job (LP: gain over keeping the range must beat max(2 × cost, 0.1% of value)). Nyx reviews
   each active job; on a close call her objection adds "hold". Kit picks.
5. The executor reads the vault again, checks the Tier limit, simulates and sends with the agent key. Otherwise it
   files a signature request with the owner's unsigned transaction. The hedge is paper only: nothing is sent.

## Ports

`src/ports.ts` is what this package needs from the others. `src/fake.ts` stands in until they land:

| Port | Owner | Now |
|---|---|---|
| `MarketData` | sol/data (DES-963/964) | `coingecko.ts` over `@familiar/sol-data` for token info, reference, derivatives, JitoSOL yield; scoring tools are demo until DES-964 |
| `StakePool` | sol/devnet (DES-962/968) | demo ratio, or none (no staking) with live data |
| `VaultProgram` | sol/program (DES-961) | in-memory demo vault that checks the same Tier limits and, like the program, refuses an agent instruction without a fresh reference near the pool price |

## HTTP API

See the header of `src/http.ts`. Types for the web are exported from `@familiar/sol-agent/types`.

The adapter over DES-961's IDL goes behind `VaultProgram` (see `prepare` in `src/ports.ts`): a range move is
close_position, swap (job lp) and open_position with the same width; a rebalance is swap with a raw amount and job
rebalance; every agent instruction but set_tier carries the meeting's CoinGecko reference.
