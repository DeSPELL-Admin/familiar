"use client";

import { CHAINS } from "@familiar/shared";
import Link from "next/link";
import { depositValue } from "../lib/deposit.ts";
import { amount, fmt, pct, usd } from "../lib/format.ts";
import { poolById, presetById } from "../lib/pools.ts";
import { useVaults, useVaultsReady } from "../lib/vault-store.ts";
import { shortAddress, useWallet } from "../lib/wallet.tsx";
import { rangeLabel } from "./cards.tsx";
import { AgentMessage, CouncilDivider } from "./chat.tsx";
import { Pips } from "./icons.tsx";
import { Side } from "./side.tsx";
import { ChainLogo, PairIcon } from "./tokens.tsx";

/**
 * Where a new vault lands after the deposit. The full council screen (meetings, signature cards, track record)
 * is screen ② (DES-830); this shows the vault that was just made and the council's first words.
 */
export function VaultScreen({ id }: { id: string }) {
  const ready = useVaultsReady();
  const wallet = useWallet();
  // Only the connected wallet's vaults: switching or disconnecting hides the previous owner's vault.
  const owner = wallet.status === "connected" ? wallet.account : null;
  const mine = useVaults(owner ?? "");
  const vault = owner ? mine.find((v) => v.id === id) : undefined;
  const pool = vault ? poolById(vault.poolId) : undefined;

  if (!ready || wallet.status === "loading") {
    return (
      <div className="app no-right">
        <Side active={id} />
        <main className="main" />
      </div>
    );
  }

  if (!vault || !pool) {
    return (
      <div className="app no-right">
        <Side active={id} />
        <main className="main">
          <div className="thread">
            <AgentMessage agent="kit">
              {!owner ? (
                <>
                  Connect the wallet that owns this vault to see it.{" "}
                  <button type="button" className="btn primary sm" onClick={() => void wallet.connect()}>
                    Connect MetaMask
                  </button>
                </>
              ) : (
                <>
                  I can’t find that vault for {shortAddress(owner)} in this browser.{" "}
                  <Link href="/new" style={{ color: "var(--ember)" }}>
                    Start a new one
                  </Link>
                  ?
                </>
              )}
            </AgentMessage>
          </div>
        </main>
      </div>
    );
  }

  const value = depositValue(vault.amounts, pool.price);
  const preset = presetById(vault.preset);
  return (
    <div className="app">
      <Side active={vault.id} />
      <main className="main">
        <header className="top">
          <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={32} />
          <div>
            <div className="title">
              {pool.token0} / {pool.token1}
            </div>
            <div className="sub">
              <ChainLogo chain={pool.chain} size={14} />
              {CHAINS[pool.chain].name} · Uniswap v4 · {pct(pool.fee, 2)} fee
            </div>
          </div>
          {vault.simulated && (
            <span className="pill amber" style={{ marginLeft: "auto" }}>
              Simulated vault
            </span>
          )}
        </header>
        <div className="thread">
          <CouncilDivider text="Vault opened" />
          <AgentMessage agent="kit" mood="happy">
            We’re on it. Your range is {rangeLabel(vault.range, pool)} and we start at Tier 0, so every move comes to
            you to sign first.
          </AgentMessage>
          <AgentMessage agent="lumen">
            We wake up when the price nears an edge, or every 30 minutes to check. I’ll bring the charts.
          </AgentMessage>
          <AgentMessage agent="nyx">I’ll bring the limits.</AgentMessage>
        </div>
      </main>
      <aside className="right">
        <div className="rtitle">POSITION</div>
        <div className="card" style={{ padding: "4px 16px" }}>
          <div className="kv">
            <span className="k">Value</span>
            <span className="v num">{usd(value)}</span>
          </div>
          <div className="kv">
            <span className="k">{pool.token0}</span>
            <span className="v num">{amount(vault.amounts[0], pool.amountDecimals)}</span>
          </div>
          <div className="kv">
            <span className="k">{pool.token1}</span>
            <span className="v num">{amount(vault.amounts[1], 2)}</span>
          </div>
          <div className="kv">
            <span className="k">Range</span>
            <span className="v num">{rangeLabel(vault.range, pool)}</span>
          </div>
        </div>
        <div className="rtitle">AUTONOMY</div>
        <div className="card" style={{ padding: "4px 16px" }}>
          <div className="kv">
            <span className="k">Tier</span>
            <span className="v">
              <Pips n={vault.tier} cap={vault.preset} />
              Tier {vault.tier}
            </span>
          </div>
          <div className="kv">
            <span className="k">Top tier</span>
            <span className="v">{preset.name}</span>
          </div>
        </div>
        <div className="rtitle">AGENT</div>
        <div className="card" style={{ padding: "4px 16px" }}>
          <div className="kv">
            <span className="k">Wallet</span>
            <span className="v mono">{shortAddress(vault.agent.address)}</span>
          </div>
          <div className="kv">
            <span className="k">ERC-8004</span>
            <span className="v">#{vault.agent.agentId} · 2 chains</span>
          </div>
        </div>
      </aside>
    </div>
  );
}
