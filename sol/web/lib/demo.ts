import type { Stamp } from "./api-types.ts";

/**
 * The stamp on every fixed number the screens show until the agent API serves real ones (sol/agent, sol/data). The
 * screens draw these with a Demo tag, never as Mainnet data.
 */
export const DEMO_STAMP: Stamp = { provider: "demo", fetchedAt: "2026-12-08T00:00:00.000Z" };
