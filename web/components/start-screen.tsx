"use client";

import Link from "next/link";
import { useVaults } from "../lib/vault-store.ts";
import { useWallet } from "../lib/wallet.tsx";
import { AGENTS, type AgentKey, Avatar, Fox } from "./characters.tsx";
import { AgentMessage, CouncilDivider } from "./chat.tsx";
import { Icon } from "./icons.tsx";
import { Side } from "./side.tsx";
import { ChainChip, PairIcon } from "./tokens.tsx";

/** Screen 0: before the wallet is connected, and connected with no vaults yet. */
export function StartScreen() {
  const wallet = useWallet();
  const connected = wallet.status === "connected";
  const vaults = useVaults(wallet.account);

  return (
    <div className="app no-right">
      <Side active={null} />
      <main className="main">
        <header className="top">
          <span className="ava kit" style={{ width: 32, height: 32 }}>
            <Fox size={28} mood={connected ? "happy" : "calm"} />
          </span>
          <div>
            <div className="title">{connected ? "Welcome" : "Familiar"}</div>
            <div className="sub">Liquidity looked after by a council of three</div>
          </div>
          <span className="chips">
            <ChainChip chain="unichain-sepolia" />
            <ChainChip chain="hedera-testnet" />
          </span>
        </header>
        {connected ? (
          <Connected count={vaults.length} />
        ) : (
          <Hero onConnect={() => void wallet.connect()} noWallet={wallet.status === "no-wallet"} />
        )}
      </main>
    </div>
  );
}

function Hero({ onConnect, noWallet }: { onConnect(): void; noWallet: boolean }) {
  const trio: [AgentKey, number][] = [
    ["lumen", 68],
    ["kit", 92],
    ["nyx", 68],
  ];
  return (
    <div className="hero">
      <div className="trio">
        {trio.map(([k, size]) => (
          <div key={k} className="c">
            <Avatar agent={k} size={size} mood={k === "kit" ? "happy" : "calm"} />
            <b style={{ color: AGENTS[k].color }}>{AGENTS[k].name}</b>
            {AGENTS[k].role}
          </div>
        ))}
      </div>
      <h1>Your Uniswap position, looked after inside the limits you set</h1>
      <p>
        Lumen reads the market, Nyx checks every move against your limits, Kit decides. Small moves they make alone.
        Bigger ones come to you to sign. When their calls beat simply holding, they get more room. You can change that
        anytime.
      </p>
      <div className="how">
        <div className="card">
          <span className="n">1</span>
          <b>Pick a pool and range</b>
          <span>ETH / USDC on Unichain or HBAR / USDC on Hedera.</span>
        </div>
        <div className="card">
          <span className="n">2</span>
          <b>Set how far they go alone</b>
          <span>Everyone starts at Tier 0: you sign every move.</span>
        </div>
        <div className="card">
          <span className="n">3</span>
          <b>Watch the council</b>
          <span>They meet every hour. Every call is logged on Hedera.</span>
        </div>
      </div>
      <button type="button" className="btn primary" style={{ marginTop: 6 }} onClick={onConnect}>
        <Icon.wallet />
        {noWallet ? "Install MetaMask" : "Connect MetaMask"}
      </button>
      <div className="foot">
        <span>Testnets only</span>
        <span>·</span>
        <span>No account, just your wallet</span>
      </div>
    </div>
  );
}

function Connected({ count }: { count: number }) {
  return (
    <div className="thread">
      <CouncilDivider text="Connected" />
      <AgentMessage agent="kit" mood="happy">
        {count
          ? `You’re in. You have ${count} vault${count > 1 ? "s" : ""}; open one on the left, or start another.`
          : "You’re in. No vaults yet, so there’s nothing for us to look after."}
      </AgentMessage>
      <AgentMessage agent="lumen">
        Two pools are open on the testnets. I’ll show you their fees when you start.
      </AgentMessage>
      <AgentMessage
        agent="kit"
        card={
          <div className="card" style={{ padding: 18, display: "flex", alignItems: "center", gap: 14, maxWidth: 560 }}>
            <PairIcon token0="ETH" token1="USDC" chain="unichain-sepolia" size={36} />
            <PairIcon token0="HBAR" token1="USDC" chain="hedera-testnet" size={36} />
            <div style={{ flex: 1 }}>
              <b>New vault</b>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>Pool → range → deposit → limits → sign</div>
            </div>
            <Link className="btn primary sm" href="/new">
              <Icon.plus />
              Start
            </Link>
          </div>
        }
      >
        Start a vault and we’ll set it up together. It takes about two minutes.
      </AgentMessage>
    </div>
  );
}
