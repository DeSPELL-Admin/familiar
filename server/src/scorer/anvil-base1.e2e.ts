/**
 * The scorer's anvil run (anvil.e2e.ts) with the base token as currency1: the order of the Hedera demo pool, where
 * the pool price is base per quote and the scorer has to turn it around for any price it reports.
 *
 *   pnpm --filter @familiar/server test:anvil      (runs both orders)
 */
process.env.SCORER_E2E_BASE = "currency1";
await import("./anvil.e2e.ts");

export {};
