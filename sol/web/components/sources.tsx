import type { Source, Stamp } from "../lib/api-types.ts";

/**
 * Where a number comes from, shown next to it:
 * Devnet (executed on Solana devnet) · Mainnet data (computed from CoinGecko mainnet data) · Paper (calculated only).
 */

export type { Source };

const SOURCES: Record<Source, { cls: string; label: string; title: string }> = {
  devnet: { cls: "mint", label: "Devnet", title: "Executed on Solana devnet" },
  "mainnet-data": { cls: "lilac", label: "Mainnet data", title: "Computed from CoinGecko mainnet data" },
  paper: { cls: "amber", label: "Paper", title: "Calculated only, never executed" },
};

const DEMO = { cls: "grey", label: "Demo", title: "Sample number until the data layer is wired in, not mainnet data" };

/**
 * The tag for a number's source. A number whose stamp says "demo" is a stand-in, so it gets the Demo tag instead of
 * Mainnet data (the agent API's rule: demo numbers are never shown as mainnet).
 */
export function SourceTag({ source, stamp }: { source: Source; stamp?: Stamp }) {
  const s = stamp?.provider === "demo" ? DEMO : SOURCES[source];
  return (
    <span className={`pill ${s.cls} srctag`} title={s.title} data-source={stamp?.provider === "demo" ? "demo" : source}>
      {s.label}
    </span>
  );
}

/** CoinGecko's attribution, required wherever its data is shown. */
export function CoinGeckoNote() {
  return <span className="cgnote">Data provided by CoinGecko</span>;
}

const TOOLS: Record<string, string> = {
  "coingecko.pool_trades": "CoinGecko · every trade on the mainnet Orca pool (time, size, price)",
  "coingecko.pool_ohlcv": "CoinGecko · pool candles, 1s to 1d",
  token_safety: "Mint and freeze authority read from chain, checked against CoinGecko (GT score)",
  backtest_range: "Replays 30 days of mainnet price history through a range: fees and LVR",
  outside_signals:
    "sol/data · the base token’s perp open interest and funding (CoinGecko derivatives), sampled over time",
  move_economics: "A range move’s fees against its LVR and costs, from mainnet prices",
  markout: "Each mainnet trade valued at the price 5 minutes later: realized LVR, an estimate",
  hedge_paper:
    "Paper short against the base token in the LP (SOL or JUP): swing, drawdown, funding and cost, never sent",
  rebalance_economics: "Swap cost from mainnet pool depth against the gain of going back to the target mix",
  stake_pool: "Our devnet stake pool: stake and unstake JitoSOL",
  lst_economics: "JitoSOL yield from the CoinGecko JitoSOL/SOL ratio against the exit cost",
};

/** Which tool worked a number out, shown as a small chip after it (a space keeps it off the text). */
export function Tool({ name }: { name: string }) {
  return (
    <>
      {" "}
      <code className="tool" title={TOOLS[name] ?? name}>
        {name}
      </code>
    </>
  );
}
