"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { devnetPoolsLine } from "../lib/pools.ts";
import { useVaults } from "../lib/vault-store.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { AGENTS, type AgentKey, Avatar } from "./characters.tsx";
import { Thread, useThread } from "./chat.tsx";
import { Composer } from "./composer.tsx";
import { Icon } from "./icons.tsx";
import { Side } from "./side.tsx";
import { OrcaChip, PairIcon, SolanaChip } from "./tokens.tsx";

/** Screen 0: before Phantom is connected, and connected with no vaults yet. */
export function StartScreen({ speed }: { speed: number }) {
  const wallet = usePhantom();
  const connected = wallet.status === "connected" && wallet.address !== null;

  return (
    <div className="app no-right">
      <Side active={null} />
      <main className="main">
        <header className="top">
          <BrandMark size={32} />
          <div>
            <div className="title">{connected ? "Welcome" : "Familiar"}</div>
            <div className="sub">Liquidity looked after by a council of three</div>
          </div>
          <span className="chips">
            <SolanaChip />
            <OrcaChip />
          </span>
        </header>
        {connected && wallet.address ? (
          <Connected key={wallet.address} address={wallet.address} speed={speed} />
        ) : (
          <Hero onConnect={wallet.connect} connecting={wallet.status === "connecting"} />
        )}
      </main>
    </div>
  );
}

function Hero({ onConnect, connecting }: { onConnect(): void; connecting: boolean }) {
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
      <h1>Your Orca position, looked after inside the limits you set</h1>
      <p>
        Lumen reads the market through CoinGecko, Nyx checks every move against your limits, Kit decides. Each job earns
        its own room: moving the range, rebalancing, and staking idle SOL. Small moves they make alone. Bigger ones come
        to you to sign. A program on Solana enforces the limits, not us.
      </p>
      <div className="how">
        <div className="card">
          <span className="n">1</span>
          <b>Pick a pool and range</b>
          <span>SOL / USDC on Orca. Ranges are tested on 30 days of real mainnet trades.</span>
        </div>
        <div className="card">
          <span className="n">2</span>
          <b>Set how far each job goes alone</b>
          <span>Range, rebalance and staking start at Tier 0: you sign every move.</span>
        </div>
        <div className="card">
          <span className="n">3</span>
          <b>Watch the council</b>
          <span>They meet when the market moves. Every call is logged on Solana with its sources.</span>
        </div>
      </div>
      <button type="button" className="btn primary" style={{ marginTop: 6 }} onClick={onConnect} disabled={connecting}>
        <Icon.wallet />
        {connecting ? "Connecting…" : "Connect Phantom"}
      </button>
      <div className="foot">
        <span>Solana devnet · test tokens</span>
        <span>·</span>
        <span>No account, just your wallet</span>
        <span>·</span>
        <span className="cgnote">Data provided by CoinGecko</span>
      </div>
    </div>
  );
}

function Connected({ address, speed }: { address: string; speed: number }) {
  const vaults = useVaults(address);
  const count = vaults.length;
  const { items, typing, say } = useThread(speed);
  const started = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: plays the greeting once, with the vault count it opened with
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void say([
      { kind: "divider", text: `Connected · ${shortAddress(address)}` },
      {
        kind: "agent",
        agent: "kit",
        mood: "happy",
        text: count
          ? `You’re in. You have ${count} vault${count > 1 ? "s" : ""}; open one on the left, or start another.`
          : "You’re in. No vaults yet, so there’s nothing for us to look after.",
      },
      {
        kind: "agent",
        agent: "lumen",
        text: `${devnetPoolsLine()} I’ll show you what they earned on mainnet, from CoinGecko, when you start.`,
      },
      {
        kind: "agent",
        agent: "kit",
        text: "Start a vault and we’ll set it up together. It takes about two minutes.",
        card: "start",
      },
    ]);
  }, []);

  return (
    <>
      <Thread
        items={items}
        typing={typing}
        renderCard={() => (
          <div className="card emptyc">
            <PairIcon token0="SOL" token1="USDC" size={36} />
            <PairIcon token0="JUP" token1="USDC" size={36} />
            <div className="emptyc-t">
              <b>New vault</b>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                Pool → range → deposit → safety check → goal → limits per job → sign
              </div>
            </div>
            <Link className="btn primary sm" href="/new">
              <Icon.plus />
              Start
            </Link>
          </div>
        )}
      />
      <Composer />
    </>
  );
}
