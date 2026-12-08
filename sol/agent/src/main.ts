/**
 * The agent server. The vault program client (DES-961) and the CoinGecko data layer (DES-963/964) are not in the
 * repository yet, so it runs on the in-memory demo vault (`fake.ts`) with the SPEC's numbers; the Memo log goes to
 * Solana when an RPC and the agent key are configured.
 */
import { Agent } from "./app.ts";
import { hostOf, loadConfig } from "./config.ts";
import { DEMO_VAULT, demoModel, demoResults, FakeData, FakeProgram } from "./fake.ts";
import { createHttpServer } from "./http.ts";
import { ClaudeModel } from "./model.ts";
import { systemClock } from "./ports.ts";
import { agentSigner, kitMemoWriter } from "./solana.ts";

const config = loadConfig();
const clock = systemClock;
const data = new FakeData(clock);
data.scoredQueue = demoResults(DEMO_VAULT, clock.now().slice(0, 10));
const program = new FakeProgram(clock);
const memoWriter = config.solana
  ? kitMemoWriter({ rpc: config.solana, signer: await agentSigner(config.solana.secret) })
  : null;

const agent = new Agent({
  data,
  stakePool: data,
  program,
  model: config.model === "claude" ? new ClaudeModel() : demoModel(),
  memoWriter,
  cluster: config.solana?.cluster ?? "devnet",
  clock,
  vaults: [DEMO_VAULT],
});

const server = createHttpServer({ agent, adminToken: config.adminToken });
server.listen(config.port, config.host, () => {
  console.log(`sol-agent on http://${config.host}:${config.port}`);
  console.log(`  council model: ${config.model}`);
  console.log(`  vault program and data: demo (in memory) until DES-961 and DES-963 land`);
  console.log(
    `  memo log: ${config.solana ? `on-chain (${hostOf(config.solana.http)})` : `off-chain, ${config.memoOff}`}`,
  );
  console.log(`  writes: ${config.adminToken ? "on (SOL_AGENT_ADMIN_TOKEN)" : "off (no SOL_AGENT_ADMIN_TOKEN)"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
