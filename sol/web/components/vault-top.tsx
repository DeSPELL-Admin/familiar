"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { VaultView } from "../lib/api-types.ts";
import { pct } from "../lib/format.ts";
import { goalSourceNote } from "../lib/goal.ts";
import { type PoolOption, pairOf, shortKey } from "../lib/pools.ts";
import { Icon } from "./icons.tsx";
import { PairIcon, SolanaLogo } from "./tokens.tsx";

/** The reference chip from the API's label: green while fresh, amber when stale or unread. */
export function ReferenceChip({ reference, base = "SOL" }: { reference: VaultView["reference"]; base?: string }) {
  const stale = reference.stale || reference.price === null;
  const demo = reference.provider === "demo";
  return (
    <span
      className={`psrc ${stale ? "stale" : "live"}`}
      data-testid="reference-chip"
      data-source={demo ? "demo" : "mainnet-data"}
      title={
        demo
          ? "Sample reference price until the agent reads CoinGecko, not mainnet data"
          : stale
            ? "CoinGecko price is older than 2 min. Moves need your signature until it updates."
            : `Mainnet ${base}/USD from CoinGecko. Our devnet pool is kept near it by a price-follow bot.`
      }
    >
      <i className="dot" />
      {/* The agent's in-memory demo data stands in for CoinGecko: the chip says Demo, not CoinGecko. */}
      {demo ? reference.label.replace(/^CoinGecko\b/, "Demo") : reference.label}
    </span>
  );
}

/** Pair, devnet pool and fee, the CoinGecko reference chip, Council / Track record, the vault menu. */
export function VaultTop({
  view,
  pool,
  onOpenPanel,
  tab = "council",
  councilHref = null,
  recordHref = null,
}: {
  view: VaultView;
  pool: PoolOption;
  /** Phones: opens the right column over the screen (the council; the track record has no right column). */
  onOpenPanel?: () => void;
  tab?: "council" | "record";
  councilHref?: string | null;
  /** The Track record page; null keeps the tab greyed (a vault with nothing scored yet). */
  recordHref?: string | null;
}) {
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  return (
    <header className="top vtop">
      <PairIcon token0={pool.token0} token1={pool.token1} size={32} />
      <div className="tophead">
        <div className="title">
          {pool.token0} / {pool.token1}
        </div>
        <div className="sub">
          <span className="pooltext">
            <SolanaLogo size={14} />
            <span className="ell">Solana Devnet · Orca Whirlpool · {pct(view.feeBps / 10_000, 2)} fee</span>
          </span>
          <span className="chipsep">·</span>
          <ReferenceChip reference={view.reference} base={pairOf(view, pool).base} />
        </div>
      </div>
      <nav className="tabs" aria-label="Vault views">
        <TabLink on={tab === "council"} href={councilHref} label="Council" />
        <TabLink on={tab === "record"} href={recordHref} label="Track record" />
      </nav>
      {onOpenPanel && (
        <button type="button" className="btn sm posbtn" onClick={onOpenPanel}>
          Position
        </button>
      )}
      <div className="menuw" ref={ref}>
        <button
          type="button"
          className="menubtn"
          aria-label="Vault menu"
          aria-expanded={menu}
          onClick={() => setMenu((m) => !m)}
        >
          <Icon.chev />
        </button>
        {menu && (
          <div className="menu">
            <div className="mi" data-testid="goal-menu" data-source={view.goal.source ?? ""}>
              Goal · {pct(Math.abs(view.goal.maxBehindHold))} behind holding at most{goalSourceNote(view.goal)}
            </div>
            <div className="mi" title={view.program}>
              Vault program<small>{shortKey(view.program)}</small>
            </div>
            <div className="mi" title={view.agent}>
              Agent key<small>fee payer only</small>
            </div>
            <div className="sepm" />
            <div className="mi" style={{ color: "var(--dim)" }}>
              Export and close come with the vault program
            </div>
          </div>
        )}
      </div>
    </header>
  );
}

function TabLink({ on, href, label }: { on: boolean; href: string | null; label: string }) {
  if (on)
    return (
      <span className="tab on" aria-current="page">
        {label}
      </span>
    );
  if (!href)
    return (
      <span className="tab dis" title="Nothing scored for this vault yet">
        {label}
      </span>
    );
  return (
    <Link className="tab" href={href}>
      {label}
    </Link>
  );
}
