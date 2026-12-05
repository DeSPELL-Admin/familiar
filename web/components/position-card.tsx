"use client";

import type { Hex } from "@familiar/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { amount, fmt, usd } from "../lib/format.ts";
import { DEPLOYMENTS } from "../lib/onchain.ts";
import { publicRead, readHead } from "../lib/owner-liquidity.ts";
import type { PoolOption } from "../lib/pools.ts";
import {
  type PositionRead,
  type PositionSummary,
  type RangeStatus,
  readPosition,
  summarize,
} from "../lib/position-read.ts";
import { TokenIcon } from "./tokens.tsx";

/** How often the card reads the chain again while open. */
const REFRESH_MS = 60_000;
/** A first read that failed is tried again this soon. */
const RETRY_MS = 5_000;

type Read =
  | { state: "loading" }
  | { state: "ready"; read: PositionRead; at: number }
  | { state: "off"; reason: string };

/**
 * The vault's position read from the chain, again every minute and whenever `version` changes (after the owner acts).
 * A null vault (the demo one, a simulated one) reads nothing.
 */
export function usePositionOnChain(pool: PoolOption, vault: string | null, version: number): Read {
  const [read, setRead] = useState<{ key: string; r: Read } | null>(null);
  const [tick, setTick] = useState(0);
  const key = `${pool.id}:${vault}`;
  /** What the last read saw: the explorer must show one more deposit or withdrawal after the owner acts. */
  const last = useRef<{ key: string; version: number; flows: number | null; need: number } | null>(null);
  useEffect(() => {
    if (!vault) return;
    const id = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, [vault]);
  useEffect(() => {
    if (!vault) return;
    let stop = false;
    void tick;
    void version;
    const d = DEPLOYMENTS[pool.id];
    const seen = last.current?.key === key ? last.current : null;
    const minFlows = seen && version !== seen.version && seen.flows !== null ? seen.flows + 1 : (seen?.need ?? 0);
    let retry: ReturnType<typeof setTimeout> | undefined;
    readHead(d)
      .catch(() => undefined)
      .then((block) =>
        readPosition(
          d,
          vault as Hex,
          publicRead(d),
          undefined,
          block === undefined ? { minFlows } : { block, minFlows },
        ),
      )
      .then((r) => {
        if (stop) return;
        last.current = {
          key,
          version,
          flows: r.flows?.length ?? (r.catchingUp ? (seen?.flows ?? null) : null),
          need: r.catchingUp ? minFlows : 0,
        };
        setRead({ key, r: { state: "ready", read: r, at: Date.now() } });
      })
      .catch((e: unknown) => {
        if (stop) return;
        // Keep the last good read on a failed refresh; a first read that fails shows the reason and tries again soon.
        if (last.current?.key === key) return;
        retry = setTimeout(() => setTick((n) => n + 1), RETRY_MS);
        setRead({ key, r: { state: "off", reason: message(e) } });
      });
    return () => {
      stop = true;
      clearTimeout(retry);
    };
  }, [key, pool.id, vault, tick, version]);
  return read && read.key === key ? read.r : { state: "loading" };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const PILL: Record<RangeStatus, { cls: string; text: string }> = {
  in: { cls: "mint", text: "In range" },
  edge: { cls: "amber", text: "Near edge" },
  out: { cls: "amber", text: "Out of range" },
  closed: { cls: "grey", text: "Closed" },
};

function signedUsd(n: number): string {
  return `${n < 0 ? "−" : "+"}${usd(Math.abs(n))}`;
}

/** Percent with a sign; past ±999% (a day's move made yearly) it says so instead of a long number. */
function signedPercent(n: number, cap = Number.POSITIVE_INFINITY): string {
  if (Math.abs(n) > cap) return n < 0 ? `below −${fmt(cap, 0)}%` : `over ${fmt(cap, 0)}%`;
  return `${n < 0 ? "−" : "+"}${fmt(Math.abs(n), 2)}%`;
}

/** Four significant digits, for a flipped price like 0.0005917. */
function p4(n: number): string {
  return Number(n.toPrecision(4)).toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

export function PositionTitle({ status }: { status: RangeStatus | null }) {
  return (
    <div className="rtitle postitle">
      POSITION
      {status && (
        <span className={`pill ${PILL[status].cls}`}>
          {status !== "closed" && <i className="dot" />}
          {PILL[status].text}
        </span>
      )}
    </div>
  );
}

/**
 * The position card (DES-900, design kit `position()`): value and change since the first deposit, the token split,
 * fees not yet collected, the range around the pool price with a unit flip, against holding, and APR. `actions` are
 * the owner's Add and Remove buttons; a watched vault shows the same card without them.
 */
export function PositionCard({ pool, read, actions }: { pool: PoolOption; read: Read; actions: ReactNode }) {
  const [flip, setFlip] = useState(false);
  if (read.state !== "ready") {
    return (
      <>
        <PositionTitle status={null} />
        <div className="card pos" data-card="position">
          <div className="lognote">
            {read.state === "loading" ? "Reading the position from the chain…" : `Position not read: ${read.reason}`}
          </div>
          {actions}
        </div>
      </>
    );
  }
  const s: PositionSummary = summarize(read.read, read.at);
  const { price, range } = read.read.pool;
  const [a, b] = [pool.token0, pool.token1];
  const shown: [number, number, number] = flip ? [1 / range.hi, 1 / price, 1 / range.lo] : [range.lo, price, range.hi];
  const print = (n: number) => (flip ? p4(n) : fmt(n, pool.priceDecimals));
  const feeLine = s.fees
    ? `${amount(s.fees.amounts[0], pool.amountDecimals)} ${a} + ${amount(s.fees.amounts[1], 2)} ${b}`
    : null;
  return (
    <>
      <PositionTitle status={s.status} />
      <div className="card pos" data-card="position">
        <div>
          <div className="val num">{usd(s.value)}</div>
          {s.sinceDeposit && (
            <div className={`chg${s.sinceDeposit.value < 0 ? " down" : ""}`}>
              {signedUsd(s.sinceDeposit.value)} ({signedPercent(s.sinceDeposit.percent)}) since deposit
            </div>
          )}
        </div>
        {actions}
        <div className="split-bar">
          <i style={{ width: `${s.tokens[0].percent}%`, background: a === "ETH" ? "#627eea" : "#8a8a9a" }} />
          <i style={{ flex: 1, background: "#3e73c4", opacity: 0.6 }} />
        </div>
        {s.tokens.map((t, i) => (
          <div className="trow" key={i === 0 ? "base" : "quote"}>
            <TokenIcon symbol={i === 0 ? a : b} size={20} />
            <span>{i === 0 ? a : b}</span>
            <span className="a">
              {amount(t.amount, i === 0 ? pool.amountDecimals : 2)} · {usd(t.value)}
            </span>
            <span className="p">{fmt(t.percent, 0)}%</span>
          </div>
        ))}
        <div className="sep" />
        <div className="fees">
          <div>
            <div className="k">Fees earned</div>
            <div className="num feev">{s.fees ? usd(s.fees.value) : "—"}</div>
            <div className="num feel">{feeLine ?? "The chain did not simulate the withdrawal."}</div>
          </div>
        </div>
        <div className="sep" />
        <div className="prhead">
          Price range
          <button
            type="button"
            className="invbtn"
            aria-label="Flip the price unit"
            aria-pressed={flip}
            onClick={() => setFlip((f) => !f)}
          >
            {flip ? `${a} per ${b}` : `${b} per ${a}`}
            <span className="sw">⇄</span>
          </button>
        </div>
        <div className="prange">
          <div>
            <small>Min</small>
            <b className="pv">{print(shown[0])}</b>
          </div>
          <div className="cur">
            <small>Current</small>
            <b className="pv">{print(shown[1])}</b>
          </div>
          <div>
            <small>Max</small>
            <b className="pv">{print(shown[2])}</b>
          </div>
        </div>
        <div className="kv">
          <span className="k">vs. just holding</span>
          <span className={`v num ${s.vsHold === null ? "" : s.vsHold < 0 ? "down" : "up"}`}>
            {s.vsHold === null ? "—" : signedUsd(s.vsHold)}
          </span>
        </div>
        <div className="kv">
          <span className="k">APR since start</span>
          <span className="v num">{s.apr === null ? "—" : signedPercent(s.apr, 999)}</span>
        </div>
        {read.read.catchingUp ? (
          <div className="lognote">
            The explorer has not shown your last deposit or withdrawal yet, so the history lines wait for it.
          </div>
        ) : read.read.flows === null ? (
          <div className="lognote">Deposit history not read from the explorer, so the history lines are left out.</div>
        ) : (
          read.read.flows.some((f) => f.price === null) && (
            <div className="lognote">A past price could not be read, so since deposit and APR are left out.</div>
          )
        )}
      </div>
    </>
  );
}
