/**
 * The agent server. The vault program client (DES-961) and the scoring tools (DES-964) are not in the repository yet,
 * so the vault is the in-memory demo vault (`fake.ts`, the SPEC's numbers). SOL_AGENT_DATA=coingecko takes the token
 * check, reference price, derivatives and JitoSOL yield from CoinGecko (sol/data). The Memo log goes to Solana when an
 * RPC and the agent key are configured, after checking the RPC is not mainnet.
 */
import { CoinGeckoClient, configFromEnv } from "@familiar/sol-data";
import { Agent } from "./app.ts";
import { CoinGeckoData, mainnetMints } from "./coingecko.ts";
import { hostOf, loadConfig } from "./config.ts";
import { DEMO_VAULT, demoModel, demoResults, demoVault, FakeData, FakeProgram, NO_STAKE_POOL } from "./fake.ts";
import { createHttpServer } from "./http.ts";
import { ClaudeModel } from "./model.ts";
import { systemClock } from "./ports.ts";
import { agentSigner, assertNotMainnet, kitMemoWriter } from "./solana.ts";

const config = loadConfig();
const clock = systemClock;
const demo = new FakeData(clock);
demo.scoredQueue = demoResults(DEMO_VAULT, clock.now().slice(0, 10));
const vault = demoVault();
const program = new FakeProgram(clock, [vault]);
const data =
  config.data === "coingecko"
    ? new CoinGeckoData({
        client: new CoinGeckoClient({ config: configFromEnv(process.env) }),
        mainnetOf: mainnetMints(vault),
        rest: demo,
      })
    : demo;
if (config.solana) await assertNotMainnet(config.solana.http);
const memoWriter = config.solana
  ? kitMemoWriter({ rpc: config.solana, signer: await agentSigner(config.solana.secret) })
  : null;

const agent = new Agent({
  data,
  // Demo data keeps the SPEC's pool ratio; real CoinGecko ratios are never compared with a made-up pool ratio.
  stakePool: config.data === "coingecko" ? NO_STAKE_POOL : demo,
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
  console.log(`  vault program: demo vault (in memory) until DES-961 lands`);
  console.log(
    `  market data: ${config.data === "coingecko" ? "CoinGecko (sol/data); scoring tools demo until DES-964" : "demo"}`,
  );
  console.log(
    `  memo log: ${config.solana ? `on-chain (${hostOf(config.solana.http)})` : `off-chain, ${config.memoOff}`}`,
  );
  console.log(`  writes: ${config.adminToken ? "on (SOL_AGENT_ADMIN_TOKEN)" : "off (no SOL_AGENT_ADMIN_TOKEN)"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
