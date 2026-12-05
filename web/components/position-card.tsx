"use client";

import type { Hex } from "@familiar/shared";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { amount, fmt, usd } from "../lib/format.ts";
import { DEPLOYMENTS, type PoolDeployment } from "../lib/onchain.ts";
import { publicRead, readHead, readReceiptBlock } from "../lib/owner-liquidity.ts";
import type { PoolOption } from "../lib/pools.ts";
import {
  CHASE_EVERY_MS,
  CHASE_MS,
  type FlowWait,
  keepChasing,
  type MoveChase,
  type PositionRead,
  type PositionSummary,
  type RangeStatus,
  readHistory,
  readNow,
  readNowAfter,
  shouldWait,
  summarize,
} from "../lib/position-read.ts";
import { agentMovesLine, type BeatHolding, type ResultTone } from "../lib/scorecard.ts";
import { TokenIcon } from "./tokens.tsx";

/** How often the card reads the chain again while open. */
const REFRESH_MS = 60_000;
/** A first read that failed is tried again this soon. */
const RETRY_MS = 5_000;
/** While the explorer catches up: a look this often, at most this many per read (`shouldWait` sets the limit). */
const WAIT_MS = 3_000;
const WAIT_TRIES = 10;

type Read =
  | { state: "loading" }
  | { state: "ready"; read: PositionRead; at: number }
  | { state: "off"; reason: string };

/**
 * The vault's position read from the chain, again every minute and whenever `version` changes (after the owner acts).
 * After an action that sent deposits or withdrawals (`wait`), the holdings show at once and the history lines wait
 * until the explorer shows those transactions. When `moved` changes (the screen saw a range move: the council handed
 * one over, a signed or shrunk move confirmed), the card reads the range again at once and every few seconds until it
 * is no longer the one it showed. A null vault (the demo one, a simulated one) reads nothing.
 */
export function usePositionOnChain(
  pool: PoolOption,
  vault: string | null,
  version: number,
  wait: FlowWait | null,
  /** Null until the screen has read the moves it starts from. */
  moved: string | null = null,
): Read {
  const [read, setRead] = useState<{ key: string; r: Read } | null>(null);
  const [tick, setTick] = useState(0);
  const [chaseTick, setChaseTick] = useState(0);
  const key = `${pool.id}:${vault}`;
  /** The vault the card has read well at least once, and the action whose transactions the explorer has shown. */
  const good = useRef<string | null>(null);
  const seen = useRef<FlowWait | null>(null);
  /** The last good read (for this vault), the moves seen so far, and the move being looked for. */
  const last = useRef<{ key: string; read: PositionRead } | null>(null);
  const movedSeen = useRef<{ key: string; moved: string } | null>(null);
  const chase = useRef<{ key: string; c: MoveChase } | null>(null);
  /** The newest holdings and range read for this vault: a slower read that started earlier never overwrites them. */
  const newest = useRef<{ key: string; startedAt: number; now: Now } | null>(null);
  const freshest = useCallback(
    (now: Now, startedAt: number): Now => {
      const n = newest.current;
      if (n && n.key === key && n.startedAt > startedAt) return n.now;
      newest.current = { key, startedAt, now };
      return now;
    },
    [key],
  );
  const show = useCallback(
    (r: PositionRead) => {
      last.current = { key, read: r };
      setRead({ key, r: { state: "ready", read: r, at: Date.now() } });
    },
    [key],
  );
  useEffect(() => {
    // Another vault: the move looked for was this one's.
    if (chase.current && chase.current.key !== key) chase.current = null;
    if (!vault || moved === null) return;
    const before = movedSeen.current;
    movedSeen.current = { key, moved };
    // The first moves the screen knows are where it starts, not new ones.
    if (!before || before.key !== key || before.moved === moved) return;
    const shown = last.current?.key === key ? last.current.read.pool.range : null;
    if (!shown) return;
    chase.current = { key, c: { range: shown, until: Date.now() + CHASE_MS } };
    setChaseTick((n) => n + 1);
  }, [key, vault, moved]);
  useEffect(() => {
    const looking = () => (chase.current?.key === key ? chase.current.c : null);
    if (!vault || chaseTick === 0 || !looking()) return;
    const ctl = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    const lookAgain = () => {
      again = setTimeout(() => setChaseTick((n) => n + 1), CHASE_EVERY_MS);
    };
    (async () => {
      // Only the holdings and the range: a move adds no deposit or withdrawal to the history the card already has.
      const startedAt = Date.now();
      const read = await readLatest(DEPLOYMENTS[pool.id], vault as Hex);
      if (ctl.signal.aborted) return;
      const now = freshest(read, startedAt);
      const prev = last.current?.key === key ? last.current.read : null;
      if (prev) show({ ...prev, ...now });
      if (keepChasing(looking(), now.pool.range, Date.now())) lookAgain();
      else chase.current = null;
    })().catch(() => {
      const c = looking();
      if (!ctl.signal.aborted && c && Date.now() < c.until) lookAgain();
    });
    return () => {
      ctl.abort();
      clearTimeout(again);
    };
  }, [chaseTick, key, pool.id, vault, show, freshest]);
  useEffect(() => {
    if (!vault) return;
    const id = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, [vault]);
  useEffect(() => {
    if (!vault) return;
    const ctl = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    void tick;
    void version;
    const d = DEPLOYMENTS[pool.id];
    const active = shouldWait(wait, seen.current, Date.now()) ? wait : null;
    const ready = show;
    (async () => {
      const startedAt = Date.now();
      const now = active ? await readAfter(d, vault as Hex, active.txs) : await readLatest(d, vault as Hex);
      if (ctl.signal.aborted) return;
      if (active) ready({ ...freshest(now, startedAt), flows: null, catchingUp: true });
      const history = await readHistory(
        d,
        vault as Hex,
        publicRead(d),
        (input, init) => fetch(input, init),
        active ? { awaitTxs: active.txs, tries: WAIT_TRIES, waitMs: WAIT_MS, signal: ctl.signal } : {},
      );
      if (ctl.signal.aborted) return;
      if (active && !history.catchingUp) seen.current = active;
      good.current = key;
      // A move looked for meanwhile may have read a newer range than this read's: the newer one stays.
      ready({ ...freshest(now, startedAt), ...history });
    })().catch((e: unknown) => {
      // Keep the last good read on a failed refresh; a first read that fails shows the reason and tries again soon.
      if (ctl.signal.aborted || good.current === key) return;
      retry = setTimeout(() => setTick((n) => n + 1), RETRY_MS);
      setRead({ key, r: { state: "off", reason: message(e) } });
    });
    return () => {
      ctl.abort();
      clearTimeout(retry);
    };
  }, [key, pool.id, vault, tick, version, wait, show, freshest]);
  return read && read.key === key ? read.r : { state: "loading" };
}

/** The holdings and the range at one block (the rest of the card comes from the history). */
type Now = Awaited<ReturnType<typeof readLatest>>;

async function readLatest(d: PoolDeployment, vault: Hex) {
  const block = await readHead(d).catch(() => undefined);
  return readNow(d, vault, publicRead(d), block);
}

/** The holdings once the RPC has reached the blocks of the owner's sent transactions. */
async function readAfter(d: PoolDeployment, vault: Hex, txs: readonly Hex[]) {
  const blocks = await Promise.all(txs.map((t) => readReceiptBlock(d, t).catch(() => null)));
  const atLeast = blocks.reduce<bigint>((m, b) => (b !== null && b > m ? b : m), 0n);
  if (atLeast === 0n) return readLatest(d, vault);
  return readNowAfter(d, vault, publicRead(d), atLeast, {
    head: () => readHead(d),
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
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

/** The agents' line in the colour the Track record gives it. */
const TONE: Record<ResultTone, string> = { mint: "up", coral: "down", dim: "" };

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
 * fees not yet collected, the range around the pool price with a unit flip, the vault against holding, the agents'
 * scored moves against holding (from the Track record), and APR. `actions` are the owner's Add and Remove buttons; a
 * watched vault shows the same card without them.
 */
export function PositionCard({
  pool,
  read,
  actions,
  owner,
  beat,
  scorerOff,
}: {
  pool: PoolOption;
  read: Read;
  actions: ReactNode;
  /** The viewer owns this vault (a watched vault is someone else's). */
  owner: boolean;
  /** The Track record's moves against holding; null while loading or when the scorer is off (`scorerOff`). */
  beat: BeatHolding | null;
  scorerOff: boolean;
}) {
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
  const agents = beat ? agentMovesLine(beat) : null;
  const { price, range } = read.read.pool;
  const [a, b] = [pool.token0, pool.token1];
  const shown: [number, number, number] = flip ? [1 / range.hi, 1 / price, 1 / range.lo] : [range.lo, price, range.hi];
  const print = (n: number) => (flip ? p4(n) : fmt(n, pool.priceDecimals));
  const feeLine = s.fees
    ? `${fmt(s.fees.amounts[0], pool.amountDecimals)} ${a} + ${fmt(s.fees.amounts[1], 2)} ${b}`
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
        {/* The whole vault against holding, every move counted (the owner's too), not the agents' score. */}
        <div className="kv">
          <span className="k">
            Vault vs. just holding
            <small>{owner ? "All moves, incl. yours" : "All moves, incl. the owner's"}</small>
          </span>
          <span className={`v num ${s.vsHold === null ? "" : s.vsHold < 0 ? "down" : "up"}`}>
            {s.vsHold === null ? "—" : signedUsd(s.vsHold)}
          </span>
        </div>
        {/* The agents' own score: the Track record's scored moves against holding, as it shows them. */}
        <div className="kv" data-row="agent-moves">
          <span className="k">
            Agent moves vs. holding
            {agents?.count && <small>{agents.count}</small>}
          </span>
          {agents ? (
            <span className={`v num ${agents.count ? TONE[agents.tone] : "wait"}`}>{agents.value}</span>
          ) : (
            <span className={`v num${scorerOff ? " wait" : ""}`}>{scorerOff ? "Scorer off" : "—"}</span>
          )}
        </div>
        <div className="kv">
          <span className="k">APR since start</span>
          <span className={`v num${s.aprWaiting ? " wait" : ""}`}>
            {s.aprWaiting ? "After 7 days" : s.apr === null ? "—" : signedPercent(s.apr, 999)}
          </span>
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
