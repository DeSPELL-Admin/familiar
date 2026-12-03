"use client";

import { CHAINS } from "@familiar/shared";
import Link from "next/link";
import type { ReactNode } from "react";
import { pct } from "../lib/format.ts";
import { DEMO_VAULTS, demoVaultRef, type VaultRef, type VaultRefState } from "../lib/vault-ref.ts";
import { shortAddress, useWallet } from "../lib/wallet.tsx";
import { AgentMessage } from "./chat.tsx";
import { Side } from "./side.tsx";
import { ChainLogo, PairIcon } from "./tokens.tsx";
import "./council.css";

/** Vault header: pair, chain, demo or simulated marks, and the Council / Track record switch. */
export function VaultTop({ vref, tab, extra }: { vref: VaultRef; tab: "council" | "ledger"; extra?: ReactNode }) {
  const { pool } = vref;
  return (
    <header className="top">
      <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={32} />
      <div>
        <div className="title">
          {pool.token0} / {pool.token1}
        </div>
        <div className="sub">
          <ChainLogo chain={pool.chain} size={14} />
          {CHAINS[pool.chain].name} · Uniswap v4 · {pct(pool.fee, 2)} fee
          {vref.demo && (
            <span className="pill grey" title={`Vault ${vref.vault}: its log is the HCS demo entries`}>
              Demo vault · HCS log
            </span>
          )}
          {vref.stored?.simulated && <span className="pill amber">Simulated vault</span>}
        </div>
      </div>
      <span className="toptail">
        {extra}
        <nav className="seg" aria-label="Vault views">
          <Link className={tab === "council" ? "on" : ""} href={`/vaults/${vref.id}`}>
            Council
          </Link>
          <Link className={tab === "ledger" ? "on" : ""} href={`/vaults/${vref.id}/ledger`}>
            Track record
          </Link>
        </nav>
      </span>
    </header>
  );
}

/** What a vault page shows before it knows the vault: loading, no wallet, or not found. */
export function VaultGate({ id, state }: { id: string; state: Exclude<VaultRefState, { status: "ready" }> }) {
  const wallet = useWallet();
  return (
    <div className="app no-right">
      <Side active={id} />
      <main className="main">
        {state.status !== "loading" && (
          <div className="thread">
            <AgentMessage agent="kit">
              {state.status === "no-wallet" ? (
                <>
                  Connect the wallet that owns this vault to see it.{" "}
                  <button type="button" className="btn primary sm" onClick={() => void wallet.connect()}>
                    Connect MetaMask
                  </button>
                </>
              ) : (
                <>
                  I can’t find that vault for {shortAddress(state.owner)} in this browser.{" "}
                  <Link href="/new" style={{ color: "var(--ember)" }}>
                    Start a new one
                  </Link>
                  ?
                </>
              )}
            </AgentMessage>
            <AgentMessage agent="lumen">
              Or watch a council at work on a demo vault, read from the HCS log:{" "}
              {DEMO_VAULTS.map((d, i) => {
                const ref = demoVaultRef(d.id);
                return ref ? (
                  <span key={d.id}>
                    {i > 0 && " · "}
                    <Link href={`/vaults/${d.id}`} style={{ color: "var(--ember)" }}>
                      {ref.pool.token0} / {ref.pool.token1} on {CHAINS[ref.chain].name}
                    </Link>
                  </span>
                ) : null;
              })}
            </AgentMessage>
          </div>
        )}
      </main>
    </div>
  );
}
