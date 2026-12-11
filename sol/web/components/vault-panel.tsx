"use client";

import type { Job as JobKey, SignalsView, Tier, VaultView } from "../lib/api-types.ts";
import { gainBasis, gainOf } from "../lib/deposit.ts";
import { fineUsd, fmt, pct, signedPct, usd } from "../lib/format.ts";
import { goalSourceNote, VS_HOLD_UNKNOWN, vsHoldView } from "../lib/goal.ts";
import { JOBS } from "../lib/jobs.ts";
import { hasSol, type PoolOption, pairOf, shortKey, type TokenSymbol } from "../lib/pools.ts";
import { emptyVault, hasRange, outOfPool, tokenRows } from "../lib/position.ts";
import type { VaultExtras } from "../lib/vault-demo.ts";
import { Avatar } from "./characters.tsx";
import { Icon, Pips } from "./icons.tsx";
import { CoinGeckoNote, SourceTag } from "./sources.tsx";
import { LstIcon, TokenIcon } from "./tokens.tsx";
import { hedgeTriggers, TriggerList } from "./vault-cards.tsx";

/**
 * The vault screen's right column, cut down to three parts (the owner's 12-08 ask): the position, one autonomy card
 * with a row per job, and a single line at the bottom with the program and the sources.
 */

const DASH = "—";
const COLORS: Record<TokenSymbol, string> = { SOL: "#9945ff", JitoSOL: "#2fbf86", JUP: "#7fb65a", USDC: "#3e73c4" };

/** The order on the autonomy card: the hedge sits under the LP it protects. */
export const JOB_ORDER: readonly JobKey[] = ["lp", "hedge", "rebalance", "lst"];

const LP_SHIFT = ["—", "1×", "2×", "4×"];
const LP_WAIT = ["—", "30 min", "15 min", "5 min"];

export function jobName(job: JobKey): string {
  return job === "lp"
    ? "LP range"
    : job === "hedge"
      ? "Hedge"
      : job === "rebalance"
        ? "Rebalance"
        : "Idle SOL → JitoSOL";
}

/** What a tier lets a job do alone, in this vault's money: "Alone up to $255 · shift 2× · 15 min". */
export function tierLine(job: JobKey, tier: Tier, view: VaultView, pool?: PoolOption): string {
  if (tier === 0) return "You sign every one";
  const def = JOBS.find((j) => j.key === job);
  if (job === "hedge") {
    const share = (def?.pctOfDelta?.[tier] ?? 0) / 100;
    return `Paper short up to ${pct(share)} of LP delta · ${fmt(view.hedge.deltaSol * share)} ${pairOf(view, pool).base}`;
  }
  const alone = fineUsd(view.valueUsd * (def?.share?.[tier] ?? 0), 0);
  if (job === "lp") return `Alone up to ${alone} · shift ${LP_SHIFT[tier]} · ${LP_WAIT[tier]}`;
  if (job === "rebalance") return `Swap alone up to ${alone}`;
  return `Stake idle SOL alone up to ${alone}`;
}

/** The jobs this vault has: LST only where there is SOL to stake. */
export function vaultJobs(pool: PoolOption): JobKey[] {
  return JOB_ORDER.filter((j) => j !== "lst" || hasSol(pool));
}

function RangeDot({ lo, px, hi, closed }: { lo: number; px: number; hi: number; closed?: boolean }) {
  const pad = (hi - lo) * 0.18;
  const a = lo - pad;
  const b = hi + pad;
  const f = (v: number) => ((v - a) / (b - a)) * 100;
  const out = px < lo || px > hi;
  const near = !out && Math.min(px - lo, hi - px) < (hi - lo) * 0.1;
  const c = closed ? "var(--dim)" : out ? "var(--coral)" : near ? "var(--amber)" : "var(--mint)";
  return (
    <div
      className="rdot"
      data-testid="range-dot"
      data-state={closed ? "closed" : out ? "out" : near ? "near" : "in"}
      style={closed ? { opacity: 0.55 } : undefined}
    >
      <div className="tr">
        <i className="band" style={{ left: `${f(lo)}%`, width: `${f(hi) - f(lo)}%` }} />
        <i
          className="pt"
          style={{
            left: `${Math.max(1, Math.min(99, f(px)))}%`,
            background: c,
            boxShadow: `0 0 0 3px var(--panel),0 0 0 4px ${c}`,
          }}
        />
      </div>
      <div className="lb">
        <span>
          {closed
            ? "Last range · tokens idle"
            : out
              ? "Out of range"
              : `${(((px - lo) / px) * 100).toFixed(1)}% to min`}
        </span>
        <span>{closed || out ? "" : `${(((hi - px) / px) * 100).toFixed(1)}% to max`}</span>
      </div>
    </div>
  );
}

export interface PanelProps {
  view: VaultView;
  pool: PoolOption;
  extras: VaultExtras;
  signals: SignalsView | null;
  /** Each job's tier and who set it, as the screen holds them (the owner can lower or raise them here). */
  tiers: Record<JobKey, Tier>;
  paused: boolean;
  /** Open as an overlay (phones). */
  open: boolean;
  onClose(): void;
  onChangeTier(): void;
  onPause(): void;
  /** Add liquidity · Remove · Collect. */
  onFunds(what: "add" | "remove" | "collect"): void;
}

const TONE = { neutral: "var(--text)", pos: "var(--mint)", neg: "var(--coral)" } as const;

export function VaultPanel(p: PanelProps) {
  const { view, pool, extras } = p;
  const rows = tokenRows(view, pool);
  const total = rows.reduce((a, r) => a + r.usd, 0);
  const pcts = rows.map((r) => (total > 0 ? Math.round((r.usd / total) * 100) : 0));
  const lo = view.range.lower;
  const hi = view.range.upper;
  const px = view.price;
  // DES-1023: a vault holding nothing has no shares to show. With no range either it was never funded ("No deposit
  // yet"); with one it was emptied and keeps its last range. A funded vault not placed in the pool has no range yet.
  const empty = emptyVault(view);
  const ranged = hasRange(view);
  const fresh = empty && !ranged;
  // Out of the pool (DES-991): the range shown is the last one, kept only for reference.
  const closed = !fresh && outOfPool(view);
  const inRange = px >= lo && px <= hi;
  const nearEdge = inRange && Math.min(px - lo, hi - px) < (hi - lo) * 0.1;
  // DES-1031: measured at the read the agent's deposit record covers; the headline stays the value now.
  const basis = gainBasis(view);
  const { usd: gain, pct: gainPct } = gainOf(view) ?? { usd: 0, pct: 0 };
  const vsHold = vsHoldView(view.goal.vsHold);
  // A small vault's gain keeps two significant digits (−$0.0036), so the amount and its % agree on the sign (DES-1034).
  // Only one too small to write shows as $0.00 (0.00%): no sign and no colour, like every zero on these screens.
  const gainZero = Math.abs(gain) < 0.000_001;
  const hedgeOn = view.hedge.on && p.tiers.hedge > 0;
  const fundingDay = p.signals?.fundingHourly == null ? null : p.signals.fundingHourly * 24;
  const dp = pool.priceDecimals;

  return (
    <aside className={`right${p.open ? " open" : ""}`} id="rp" aria-label="Vault">
      <div className="rp-close">
        <b>Vault</b>
        <button type="button" className="btn sm ghost" onClick={p.onClose}>
          <Icon.x />
          Close
        </button>
      </div>
      <div className="rtitle" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        POSITION
        {fresh ? (
          <span className="pill" data-testid="pool-state" title="Nothing is in the vault yet">
            No deposit yet
          </span>
        ) : !ranged ? (
          // Funded but no range placed yet (DES-1023): nothing was closed, the tokens just wait for the first range.
          <span
            className="pill"
            data-testid="pool-state"
            title="The tokens are in the vault; no range is placed in the pool yet"
          >
            Not in the pool yet
          </span>
        ) : closed ? (
          <span
            className="pill"
            data-testid="pool-state"
            title="The council closed the LP position; every token is idle"
          >
            Out of the pool
          </span>
        ) : inRange ? (
          <span className={`pill ${nearEdge ? "amber" : "mint"}`}>
            <i className="dot" style={{ background: nearEdge ? "var(--amber)" : "var(--mint)" }} />
            {nearEdge ? "Near edge" : "In range"}
          </span>
        ) : (
          <span className="pill coral">Out of range</span>
        )}
      </div>
      <div className="card pos" data-testid="position">
        <div>
          <div className="val">{usd(view.valueUsd)}</div>
          {basis && (
            <div
              className={`chg${gainZero ? " zero" : gain < 0 ? " neg" : ""}`}
              title={basis.title}
              data-testid="gain-line"
            >
              {gainZero ? "" : gain < 0 ? "−" : "+"}
              {gainZero ? "$0.00 (0.00%)" : `${fineUsd(Math.abs(gain))} (${signedPct(gainPct, 2)})`} {basis.label}
              {pool.token0 !== "SOL" && " · test tokens"}
              {basis.devnet && <SourceTag source="devnet" />}
            </div>
          )}
        </div>
        <div className="posbtns">
          <button type="button" className="btn sm" onClick={() => p.onFunds("add")}>
            <Icon.plus />
            Add liquidity
          </button>
          <button type="button" className="btn sm" onClick={() => p.onFunds("remove")}>
            <Icon.minus />
            Remove
          </button>
        </div>
        {empty && (
          <p className="pos-empty" data-testid="pos-empty">
            {fresh ? "Nothing deposited yet" : "Nothing in the vault now"} ·{" "}
            <button type="button" className="link" onClick={() => p.onFunds("add")}>
              Add liquidity
            </button>
          </p>
        )}
        <div className="split-bar">
          {/* An empty vault's bar stays an empty track: no split to draw. */}
          {(empty ? [] : rows).map((r, i) => (
            <i
              key={`${r.sym}-${r.note ?? i}`}
              style={{
                ...(i === rows.length - 1 ? { flex: 1 } : { width: `${pcts[i]}%` }),
                background: COLORS[r.sym],
                ...(r.sym === "USDC" ? { opacity: 0.6 } : {}),
              }}
            />
          ))}
        </div>
        {rows.map((r, i) => (
          <div className="trow" key={`${r.sym}-${r.note ?? i}`}>
            <TokenIcon symbol={r.sym} size={20} />
            <span>
              {r.sym}
              {r.note && <small className="tnote">{r.note}</small>}
            </span>
            <span className="a">
              {r.amount} · {usd(r.usd)}
            </span>
            <span className="p">{total > 0 ? `${pcts[i]}%` : DASH}</span>
          </div>
        ))}
        <div className="sep" />
        <div className="fees">
          <div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>Fees earned</div>
            <div className="num" style={{ fontWeight: 750, fontSize: 18 }}>
              {usd(view.feesUsd)}
            </div>
            <div className="num" style={{ fontSize: 12, color: "var(--dim)" }}>
              {extras.feeAmounts ? (
                <>
                  {fmt(extras.feeAmounts[0], pool.token0 === "SOL" ? 4 : 2)} {pool.token0} ·{" "}
                  {fmt(extras.feeAmounts[1], 2)} {pool.token1}
                </>
              ) : (
                DASH
              )}
            </div>
          </div>
          <button type="button" className="btn sm" style={{ marginLeft: "auto" }} onClick={() => p.onFunds("collect")}>
            Collect
          </button>
        </div>
        <div className="sep" />
        <div style={{ fontSize: 12, color: "var(--muted)", display: "flex", justifyContent: "space-between" }}>
          Price range
          <span>
            {pool.token1} per {pool.token0}
          </span>
        </div>
        <div className="prange">
          <div>
            <small>{closed && ranged ? "Last min" : "Min"}</small>
            <b>{ranged ? fmt(lo, dp) : DASH}</b>
          </div>
          <div style={{ borderColor: "var(--line2)" }}>
            <small>Current</small>
            <b>{fmt(px, dp)}</b>
          </div>
          <div>
            <small>{closed && ranged ? "Last max" : "Max"}</small>
            <b>{ranged ? fmt(hi, dp) : DASH}</b>
          </div>
        </div>
        {ranged && <RangeDot lo={lo} px={px} hi={hi} closed={closed} />}
        <div className="kv">
          <span className="k">vs. just holding</span>
          <span className="v num">
            <b
              style={{ color: TONE[vsHold.tone] }}
              data-testid="vs-hold"
              title={vsHold.text === "—" ? VS_HOLD_UNKNOWN : undefined}
            >
              {vsHold.text}
            </b>
            <span
              style={{ color: "var(--dim)", fontWeight: 500 }}
              data-testid="goal-limit"
              data-source={view.goal.source ?? ""}
              title={view.goal.source === "default" ? "No goal saved for this vault, so the agents use −3%" : undefined}
            >
              · limit {signedPct(view.goal.maxBehindHold)}
              {goalSourceNote(view.goal)}
            </span>
          </span>
        </div>
        <div className={`kv${hedgeOn && fundingDay !== null ? " nob" : ""}`} style={{ whiteSpace: "nowrap" }}>
          <span className="k">LP hedge · paper</span>
          <span className="v num" data-testid="hedge-row">
            {hedgeOn ? (
              <>
                {fmt(view.hedge.paperShortSol)} {pairOf(view, pool).base} short ·{" "}
                <span style={{ color: "var(--mint)" }}>
                  {extras.hedgeSwing === null ? DASH : signedPct(extras.hedgeSwing)}
                </span>
              </>
            ) : (
              <span style={{ color: "var(--dim)" }}>Off</span>
            )}
          </span>
        </div>
        {hedgeOn && (
          <div className="kv fundrow" style={{ whiteSpace: "nowrap" }}>
            <span className="k">└ Funding</span>
            <span
              className="v num"
              data-testid="funding-row"
              style={{ color: fundingDay !== null && fundingDay < 0 ? "var(--coral)" : "var(--muted)" }}
            >
              {fundingDay === null
                ? DASH
                : `shorts ${fundingDay >= 0 ? "earn" : "pay"} ${pct(Math.abs(fundingDay), 2)}/day`}
            </span>
          </div>
        )}
      </div>

      <div className="rtitle" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        AUTONOMY · PER JOB
        {p.paused && <span className="pill amber">Paused</span>}
      </div>
      <div className="card tierc" data-testid="autonomy">
        <div>
          {vaultJobs(pool).map((j) => {
            const off = j === "hedge" && !view.hedge.on;
            const tier = p.tiers[j];
            const cap = view.tiers[j].cap;
            const sub = j === "hedge";
            return (
              <div
                key={j}
                className={`jr${sub ? " sub" : ""}`}
                title={p.paused ? "Paused" : off ? "Off" : `${tierLine(j, tier, view, pool)} · cap Tier ${cap}`}
                data-job={j}
              >
                <span className="nm">
                  {sub && "└ "}
                  {j === "lst" && <LstIcon size={14} />}
                  {jobName(j)}
                  {sub && <SourceTag source="paper" />}
                </span>
                {off ? <span className="off">Off</span> : <Pips n={tier} cap={cap} />}
                <b className="tn num">{off ? "–" : tier}</b>
              </div>
            );
          })}
        </div>
        <div className="tbtns">
          <button type="button" className="btn sm" onClick={p.onChangeTier}>
            Change tier
          </button>
          <button type="button" className={`btn sm${p.paused ? " primary" : ""}`} onClick={p.onPause}>
            {p.paused && <Icon.lock />}
            {p.paused ? "Resume" : "Pause council"}
          </button>
        </div>
      </div>
      <div className="cgfoot">
        <span title={view.program}>Vault program {shortKey(view.program)} checks every limit</span>
      </div>
      <div className="cgfoot" style={{ paddingTop: 0 }}>
        <SourceTag source="devnet" />
        <SourceTag source="mainnet-data" />
        <SourceTag source="paper" />
        {view.reference.provider === "demo" && <SourceTag source="mainnet-data" stamp={view.reference} />}
        <span className="r">
          <CoinGeckoNote />
        </span>
      </div>
    </aside>
  );
}

/* ── Change tier ──────────────────────────────────────────────────────── */

export function TierSheet({
  view,
  pool,
  tiers,
  job,
  pick,
  hedgeTarget,
  onJob,
  onPick,
  onTarget,
  onClose,
  onApply,
  raiseLabel = "Raise in Phantom",
  problem = null,
}: {
  view: VaultView;
  pool: PoolOption;
  tiers: Record<JobKey, Tier>;
  job: JobKey;
  pick: Tier;
  /** The demo's hedge target; the live vault leaves it out (the agent sizes the hedge, the sheet only sets tiers). */
  hedgeTarget?: number;
  onJob(j: JobKey): void;
  onPick(t: Tier): void;
  onTarget?(x: number): void;
  onClose(): void;
  onApply(): void;
  /** The raise button's words: the live vault asks in the chat first, then the owner signs on the request's card. */
  raiseLabel?: string;
  /** Why Apply didn't go (the sheet stays open). */
  problem?: string | null;
}) {
  const cur = tiers[job];
  const cap = view.tiers[job].cap;
  const same = pick === cur;
  const up = pick > cur;
  const hedgeShare = ((JOBS.find((j) => j.key === "hedge")?.pctOfDelta?.[tiers.hedge] ?? 0) as number) / 100;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop closes the sheet; Escape-free demo sheet
    // biome-ignore lint/a11y/useKeyWithClickEvents: the Close button is the keyboard path
    <div className="tier-bg" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tsheet" role="dialog" aria-label="Change tier">
        <div className="hdr">
          <Avatar agent="nyx" size={40} />
          <b style={{ fontSize: 18 }}>Change tier</b>
          <span className="pill grey num">
            {jobName(job)} · Tier {cur}
          </span>
        </div>
        <div className="jtabs">
          {vaultJobs(pool).map((j) => (
            <button key={j} type="button" className={j === job ? "on" : ""} onClick={() => onJob(j)}>
              {j === "hedge" ? "LP hedge" : j === "lst" ? "LST" : jobName(j)}
            </button>
          ))}
        </div>
        {([0, 1, 2, 3] as const).map((n) => (
          <button key={n} type="button" className={`opt${pick === n ? " on" : ""}`} onClick={() => onPick(n)}>
            <Pips n={n} cap={3} />
            <div>
              <div className="lb num">
                Tier {n}
                {n > cap && (
                  <span className="pill amber" style={{ height: 20, fontSize: 11, marginLeft: 6 }}>
                    Above your cap
                  </span>
                )}
              </div>
              <div className="sm num">{tierLine(job, n, view, pool)}</div>
            </div>
            <span className="sm">
              {n < cur ? (
                "Instant"
              ) : n > cur ? (
                <>
                  <Icon.lock /> Sign
                </>
              ) : (
                "Current"
              )}
            </span>
          </button>
        ))}
        {job === "hedge" && (
          <>
            {onTarget && (
              <>
                <div className="rtitle">TARGET · SHARE OF THE {pairOf(view, pool).base} IN YOUR LP</div>
                <div className="seg3 four">
                  {[0, 0.25, 0.5, 0.75].map((x) => (
                    <button key={x} type="button" className={hedgeTarget === x ? "on" : ""} onClick={() => onTarget(x)}>
                      <b>{pct(x)}</b>
                      {x === 0 ? "Off" : x <= hedgeShare ? "Alone" : "You sign"}
                    </button>
                  ))}
                </div>
              </>
            )}
            <div className="rtitle">RE-HEDGES ON ITS OWN WHEN ({hedgeTriggers(pairOf(view, pool).base).length})</div>
            <TriggerList base={pairOf(view, pool).base} />
            <div className="note">
              <SourceTag source="paper" />
              <span>
                The hedge protects the LP range. The tier is how far it may re-size alone; no perp order is ever sent.
              </span>
            </div>
          </>
        )}
        {problem && (
          <p className="chat-hint" role="alert" data-testid="tier-problem">
            {problem}
          </p>
        )}
        <div className="acts">
          <button type="button" className="btn ghost sm" onClick={onClose}>
            Close
          </button>
          <button type="button" className={`btn sm${same ? "" : " primary"}`} disabled={same} onClick={onApply}>
            {up && <Icon.lock />}
            {up ? raiseLabel : same ? "No change" : "Lower now"}
          </button>
        </div>
      </div>
    </div>
  );
}
