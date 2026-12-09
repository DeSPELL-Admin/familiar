import type { ReactNode } from "react";
import type { SignalsView, VaultView } from "../lib/api-types.ts";
import { fmt, pct, signedPct, usd } from "../lib/format.ts";
import { lpLimits, type MoveCheck } from "../lib/limits.ts";
import type { LstFigures } from "../lib/lst.ts";
import type { VaultExtras } from "../lib/vault-demo.ts";
import type { AgentKey, Mood } from "./characters.tsx";
import type { ChatItem } from "./chat.tsx";
import { Tool } from "./sources.tsx";
import { bestRow, type ScoreRow, scoreOf, Wake } from "./vault-cards.tsx";

/**
 * What the council says on the SOL/USDC vault screen: Council #13 and #14 (SPEC), the seven exception scenes and the
 * quick replies. Lines quote the vault, signal and LST numbers they are given, so they follow the API once it serves
 * them; the meeting itself (who says what) is the demo's until GET /vaults/:v/meetings serves real ones.
 * Cards are named by key; the screen draws them.
 */

export type Scene = "hedge-up" | "safety" | "stale" | "drift" | "fail" | "funding" | "depeg";
export const SCENES: readonly Scene[] = ["hedge-up", "safety", "stale", "drift", "fail", "funding", "depeg"];

export function isScene(x: unknown): x is Scene {
  return typeof x === "string" && (SCENES as readonly string[]).includes(x);
}

const a = (
  agent: AgentKey,
  text: ReactNode,
  o: { mood?: Mood; to?: AgentKey; card?: string; tag?: ReactNode } = {},
): ChatItem => ({
  kind: "agent",
  agent,
  text,
  ...(o.mood ? { mood: o.mood } : {}),
  ...(o.to ? { replyTo: o.to } : {}),
  ...(o.card ? { card: o.card } : {}),
  ...(o.tag ? { tag: o.tag } : {}),
});
const u = (text: string): ChatItem => ({ kind: "user", text });
const div = (text: string, extra: ReactNode): ChatItem => ({ kind: "divider", text, extra });

/** Council #14's candidates: same width the owner picked, four centres and holding (SPEC). */
export const SCORE_14: readonly ScoreRow[] = [
  { name: "Hold", range: "136.20 – 149.10", fee: 1.1, lvr: 0.62, cost: 0, hold: true },
  { name: "Center on 1h TWAP", range: "135.40 – 148.30", fee: 2.41, lvr: 0.71, cost: 0.18 },
  { name: "Center on price", range: "135.93 – 148.83", fee: 2.52, lvr: 0.74, cost: 0.18 },
  { name: "Center on 1h trend", range: "138.10 – 151.20", fee: 2.64, lvr: 0.74, cost: 0.18 },
  { name: "Center on reference", range: "136.50 – 149.40", fee: 2.6, lvr: 0.74, cost: 0.18 },
];
export const SCORE_BAR = 1.02;

/** "Move it now" at 13:20: holding wins. */
export const SCORE_NOW: readonly ScoreRow[] = [
  { name: "Hold", range: "138.10 – 151.20", fee: 2.58, lvr: 0.74, cost: 0, hold: true },
  { name: "Center on price", range: "136.16 – 149.06", fee: 2.62, lvr: 0.74, cost: 0.18 },
];

/** The range Council #14 left and the one it moved to. */
export const MOVE_14 = { from: { lo: 136.2, hi: 149.1 }, to: { lo: 138.1, hi: 151.2 } };

export interface ScriptInput {
  view: VaultView;
  signals: SignalsView;
  extras: VaultExtras;
  lst: LstFigures;
  /** Council #14's move against LP Tier 2. */
  moved: MoveCheck;
  /** The hedge tier when the council met (hedge-up starts at 0). */
  hedgeTier: number;
  /** The "Replay" button on Council #14's divider. */
  replay?: ReactNode;
}

const days = (n: number) => `${Math.round(n)} day${Math.round(n) === 1 ? "" : "s"}`;

export function council(s: ScriptInput): ChatItem[] {
  const { view, signals, extras, lst, moved } = s;
  const ref = view.reference.price;
  const oi = signals.openInterestChange1h;
  const best = bestRow(SCORE_14);
  const hold = SCORE_14.find((r) => r.hold);
  const gap = best && hold ? scoreOf(best) - scoreOf(hold) : 0;
  const idle = view.holdings.jitoSolInSol;
  const lstLimit = view.valueUsd * 0.1;
  const peg = extras.peg;
  const lpTier = view.tiers.lp.tier;
  return [
    div("Council #13 · 12:00", [
      <Wake key="w" kind="price" text="Woke on: rebalance drift 57 / 43" />,
      <span key="p" className="pill grey">
        Held
      </span>,
    ]),
    a(
      "kit",
      <>
        The vault is 57% SOL against your 50 / 50. Swapping 0.36 SOL back costs $0.06 at today’s mainnet pool depth and
        gains $0.04
        <Tool name="rebalance_economics" />. Rebalancing waits.
      </>,
      { card: "held-212" },
    ),
    div("Council #14 · 13:00", [
      <Wake key="w" kind="out" text={`Woke on: ${signals.wakeOn ?? "scheduled look"}`} />,
      <span key="r">{s.replay}</span>,
    ]),
    a(
      "lumen",
      <>
        SOL perp open interest {oi !== null && oi >= 0 ? "jumped" : "moved"}{" "}
        <b>{oi === null ? "—" : pct(Math.abs(oi))}</b> in an hour and funding is{" "}
        <b>{signals.fundingVs7d === null ? "—" : `${fmt(signals.fundingVs7d, 1)}×`}</b> its 7-day average
        <Tool name="outside_signals" />. Longs are crowding in.
      </>,
      { mood: "think", card: "outside" },
    ),
    a(
      "lumen",
      <>
        The pool is at <b>{fmt(view.price)}</b>, {pct((MOVE_14.from.hi - view.price) / view.price, 1)} from the top of{" "}
        {fmt(MOVE_14.from.lo)} – {fmt(MOVE_14.from.hi)}
        <Tool name="coingecko.pool_ohlcv" />. Drift over the last hour is upward.
      </>,
    ),
    a(
      "nyx",
      <>
        Before we score anything: both tokens check out
        <Tool name="token_safety" />.
      </>,
      { to: "lumen", card: "token-ok" },
    ),
    a(
      "nyx",
      <>
        And our devnet pool {ref === null ? "has no reference to check" : "agrees with the CoinGecko reference"}
        <Tool name="reference_price" />.
      </>,
      { card: "guard" },
    ),
    a(
      "lumen",
      "Same width as you picked, four centers, and holding. Fees and LVR replay 30 days of mainnet prices, not our devnet volume:",
      { card: "score" },
    ),
    a(
      "kit",
      <>
        {best?.name ?? "The best center"} beats holding by <b>{usd(gap)}</b>, over the {usd(SCORE_BAR)} bar. I want{" "}
        <b>{best?.range}</b>.
      </>,
      { mood: "think" },
    ),
    a(
      "nyx",
      <>
        Rebalancing into it takes a <b>{usd(moved.size, 0)}</b> swap
        <Tool name="check_limits" />, a {moved.shift.toFixed(1)}× shift. LP Tier {lpTier} allows {usd(moved.sizeMax, 0)}{" "}
        and {moved.shiftMax}×.
      </>,
      { to: "kit" },
    ),
    a(
      "nyx",
      <>
        Simulated the same transaction
        <Tool name="simulate_move" />. The vault program accepts it. Cleared.
      </>,
      { mood: "alert" },
    ),
    a("kit", "Doing it.", { mood: "happy", card: "moved" }),
    s.hedgeTier === 0
      ? a(
          "nyx",
          "The hedge is still at Tier 0, so I only score what a 25% paper short would have done. With longs this crowded, it would have helped.",
          { card: "hedge-shadow" },
        )
      : a(
          "nyx",
          <>
            The move put more SOL in the LP: 3.10 → {fmt(view.hedge.deltaSol)}. That’s trigger ①, so the paper short
            follows to keep your {pct(view.hedge.targetRatio)} target
            <Tool name="hedge_paper" />. With longs this crowded I wouldn’t go past it: more would be a bet, not a
            hedge.
          </>,
          { card: "hedge" },
        ),
    a(
      "lumen",
      <>
        The move left <b>{fmt(idle, 4)} SOL</b> idle in the vault; Orca took only what fits the new range. JitoSOL paid{" "}
        <b>{pct(lst.apy, 1)}</b> a year over 30 days
        <Tool name="coingecko.simple_price" />, and an instant exit costs {pct(lst.exitFee, 1)}
        <Tool name="lst_economics" />. It pays off if the SOL sits for {days(lst.breakEvenDays)}.
      </>,
    ),
    a(
      "nyx",
      <>
        Peg is {peg ? `fine: ${fmt(peg.market, 4)} on the market against the pool’s ${fmt(peg.pool, 4)}` : "unknown"}
        <Tool name="stake_pool" />. {usd(idle * view.price, 0)} is inside LST Tier {view.tiers.lst.tier} (
        {usd(lstLimit, 0)}). It’s not covered by the LP hedge, and doesn’t need to be: it’s still SOL.
      </>,
      { to: "lumen" },
    ),
    a("kit", "Staking it.", { mood: "happy", card: "lst" }),
    a(
      "kit",
      "Range moved inside your limits, so no signature. The LP hedge stays on paper, and idle SOL now earns staking yield. Rebalancing still waits: fixing 57 / 43 costs more than it earns.",
    ),
  ];
}

/* ── Exception scenes ─────────────────────────────────────────────────── */

export function hedgeUpA(): ChatItem[] {
  return [
    div("14:00 · Scoring", [
      <Wake key="w" kind="price" text="Scheduled scoring" />,
      <span key="p" className="pill mint">
        Tier up
      </span>,
    ]),
    a(
      "nyx",
      <>
        Scored the paper hedge against the unhedged LP
        <Tool name="track_record" />: 4 of the last 5 calls cut swing and drawdown after funding.
      </>,
      { card: "hedge-score" },
    ),
  ];
}

export function hedgeUpB(view: VaultView): ChatItem[] {
  return [
    a(
      "nyx",
      `That earns the hedge Tier 1: a paper short up to 25% of LP delta, ${fmt(view.hedge.deltaSol * 0.25)} SOL. Your hedge cap is Tier ${view.tiers.hedge.cap}.`,
      { card: "tier:hedge:0:1:results" },
    ),
    a("kit", "Still paper. Nothing is sent to a perp venue; this only changes what we track and score.", {
      card: "hedge-on",
    }),
  ];
}

export function safety(): ChatItem[] {
  return [
    div("Council #15 · 14:00", [
      <Wake key="w" kind="price" text="Woke on: rebalance drift 61 / 39" />,
      <span key="p" className="pill coral">
        Blocked
      </span>,
    ]),
    a(
      "lumen",
      <>
        Drift reached 61 / 39. The cheapest quote for the swap back goes through a pool pricing “USDC” 0.4% better
        <Tool name="coingecko.pool_trades" />.
      </>,
      { mood: "think" },
    ),
    a(
      "nyx",
      <>
        That “USDC” is not our USDC
        <Tool name="token_safety" />.
      </>,
      { to: "lumen", mood: "alert", card: "token-bad" },
    ),
    a(
      "nyx",
      "Same symbol, different mint, and someone can freeze it. The vault program only calls our Orca pool anyway, but a quote from it means something is off. Nothing moves alone until you look.",
    ),
    a("kit", "Council paused. Your funds are where they were. Resume from Autonomy when you’re happy."),
  ];
}

export function stale(view: VaultView): ChatItem[] {
  const age = view.reference.ageSec;
  return [
    div("Council #15 · 14:00", [
      <Wake key="w" kind="price" text="Woke on: 1.9% from range edge" />,
      <span key="p" className="pill amber">
        Needs you
      </span>,
    ]),
    a(
      "lumen",
      <>
        The pool is at <b>148.30</b>, 1.9% from the top of {fmt(view.range.lower)} – {fmt(view.range.upper)}
        <Tool name="pool_state" />. Shifting up to 142.70 – 155.80 would beat holding.
      </>,
      { mood: "think" },
    ),
    a(
      "nyx",
      <>
        The CoinGecko reference hasn’t updated for {age === null ? "a while" : `${Math.round(age / 60)} minutes`}
        <Tool name="reference_price" />. Our limit is 2.
      </>,
      { to: "lumen", mood: "alert" },
    ),
    a("nyx", "Without a fresh reference the vault program rejects moves made alone. So this one comes to you.", {
      card: "stale",
    }),
    a(
      "kit",
      "Sign it if you’re fine with the pool price as it is. Otherwise I’ll ask again when the reference updates.",
    ),
  ];
}

export function drift(): ChatItem[] {
  return [
    div("Council #15 · 14:00", [
      <Wake key="w" kind="price" text="Woke on: price +2.6% in one slot" />,
      <span key="p" className="pill coral">
        Blocked
      </span>,
    ]),
    a(
      "lumen",
      <>
        Our pool jumped to <b>146.10</b> in one slot
        <Tool name="pool_state" />. That’s near the top of 138.10 – 151.20 if it keeps going.
      </>,
      { mood: "think" },
    ),
    a("kit", "If it holds there, we should follow it up.", { to: "lumen" }),
    a(
      "nyx",
      <>
        Wait. CoinGecko says <b>142.40</b>
        <Tool name="reference_price" />. Our devnet pool is 2.6% off it.
      </>,
      { to: "kit", mood: "alert", card: "guard-drift" },
    ),
    a(
      "nyx",
      "That’s devnet pool lag, not the market: a big test swap went through and the price-follow bot hasn’t pulled it back yet. Nothing moves alone until the two agree again.",
    ),
    a("lumen", "I’ll look again once the pool is back within 2% of the reference."),
  ];
}

export function fail(): ChatItem[] {
  return [
    div("Council #15 · 13:05", [
      <Wake key="w" kind="out" text="Woke on: price +3.4% in 4 min" />,
      <span key="p" className="pill coral">
        Failed
      </span>,
    ]),
    a(
      "lumen",
      <>
        SOL jumped to <b>149.60</b> in four minutes
        <Tool name="coingecko.simple_price" />. We’re near the top of the range again.
      </>,
      { mood: "think" },
    ),
    a(
      "kit",
      <>
        Then we shift again, up to <b>143.40 – 156.30</b>.
      </>,
      { to: "lumen" },
    ),
    a(
      "nyx",
      <>
        Inside LP Tier 2 on size
        <Tool name="check_limits" />. Sending.
      </>,
      { to: "kit" },
    ),
    a("kit", "Sent.", { card: "fail" }),
    a(
      "nyx",
      "The vault program stopped it: the wait after the 13:00 move hadn’t passed. I skipped the simulation to be fast, and the on-chain check caught what I missed.",
      { mood: "alert" },
    ),
    a("kit", "Nothing changed: same range, same funds. Only the network fee was spent. We look again at 13:16."),
  ];
}

export function funding(signals: SignalsView): ChatItem[] {
  const day = signals.fundingHourly === null ? null : signals.fundingHourly * 24;
  return [
    div("Council #15 · 14:00", [
      <Wake key="w" kind="out" text={`Woke on: ${signals.wakeOn ?? "funding"}`} />,
      <span key="p" className="pill amber">
        Hedge cut
      </span>,
    ]),
    a(
      "lumen",
      <>
        SOL funding flipped: shorts now {day !== null && day < 0 ? "pay" : "earn"}{" "}
        <b>{day === null ? "—" : `${pct(Math.abs(day), 2)} a day`}</b>
        <Tool name="outside_signals" />. Longs are unwinding.
      </>,
      { mood: "think" },
    ),
    a(
      "nyx",
      <>
        Over our 0.05% line. That’s trigger ④: the protection costs more than it’s worth, so the paper short goes to
        half
        <Tool name="hedge_paper" />.
      </>,
      { to: "lumen", card: "hedge-funding" },
    ),
    a(
      "kit",
      "Lowering a hedge never needs a signature. It goes back to 25% on its own when funding calms down, or now if you say “Hedge now”.",
    ),
  ];
}

export function depeg(view: VaultView, peg: { market: number; pool: number }): ChatItem[] {
  const gap = peg.market / peg.pool - 1;
  return [
    div("Council #15 · 14:00", [
      <Wake key="w" kind="out" text={`Woke on: JitoSOL ${signedPct(gap, 1)} vs. pool rate`} />,
      <span key="p" className="pill amber">
        Needs you
      </span>,
    ]),
    a(
      "lumen",
      <>
        JitoSOL trades at <b>{fmt(peg.market, 4)} SOL</b> on CoinGecko against a pool rate of {fmt(peg.pool, 4)}
        <Tool name="coingecko.simple_price" />. That’s {pct(Math.abs(gap), 1)} under.
      </>,
      { mood: "think" },
    ),
    a(
      "nyx",
      <>
        Over our 0.5% line
        <Tool name="lst_economics" />. No more staking until it closes.
      </>,
      { to: "lumen", mood: "alert", card: "lst-depeg" },
    ),
    a(
      "nyx",
      `Exiting now through the stake pool gets the full rate but takes until the epoch ends, about 2 days. An instant exit would lock in the ${pct(Math.abs(gap), 1)} gap.`,
    ),
    a(
      "kit",
      `Your ${fmt(view.holdings.jitoSol, 4)} JitoSOL stays put for now. Tell me if you want out; I won’t exit on my own while it’s off peg.`,
    ),
  ];
}

/* ── Quick replies ─────────────────────────────────────────────────────── */

export type Reply = "lower" | "now" | "adjust" | "why" | "hedge" | "hwhen" | "lst" | "today";

export const REPLIES: readonly [Reply, string][] = [
  ["lower", "Drop LP to Tier 1"],
  ["now", "Move it now"],
  ["adjust", "Adjust the range"],
  ["why", "Why this range?"],
  ["hedge", "Is the hedge worth it?"],
  ["hwhen", "When does the hedge move?"],
  ["lst", "Why stake idle SOL?"],
  ["today", "How are we doing today?"],
];

export function replyLines(r: Exclude<Reply, "adjust" | "lower">, s: ScriptInput): ChatItem[] {
  const { view, lst, signals } = s;
  const label = REPLIES.find(([k]) => k === r)?.[1] ?? r;
  const short = view.hedge.paperShortSol;
  const perDay = signals.fundingHourly === null ? null : short * view.price * signals.fundingHourly * 24;
  switch (r) {
    case "why":
      return [
        u(label),
        a(
          "kit",
          <>
            SOL spent 81% of the last 30 days inside a range this wide
            <Tool name="backtest_range" />, and on that month of mainnet prices the 1h-trend center beat holding by
            $1.24 a day
            <Tool name="move_economics" />. Lumen’s full table is in Council #14.
          </>,
        ),
      ];
    case "hedge":
      return [
        u(label),
        a(
          "kit",
          <>
            So far, yes on paper
            <Tool name="hedge_paper" />: the {fmt(short)} SOL short cut the vault’s swing by{" "}
            {s.extras.hedgeSwing === null ? "—" : pct(Math.abs(s.extras.hedgeSwing))} over 24h
            {perDay !== null &&
              `, and funding ${perDay >= 0 ? "paid" : "cost"} shorts about ${usd(Math.abs(perDay))} a day`}
            . Cost is zero because nothing is executed.
          </>,
        ),
        a(
          "kit",
          "One thing it doesn’t do: a hedge removes price direction, not LVR. The fees-minus-LVR score of the LP stays the same either way.",
          { card: "hedge" },
        ),
      ];
    case "now":
      return [
        u(label),
        div("Council #15 · 13:20", <Wake kind="chat" text="Woke on: you asked" />),
        a(
          "lumen",
          <>
            Price 142.61
            <Tool name="coingecko.simple_price" />, inside the new range.
          </>,
          { card: "score-now" },
        ),
        a(
          "nyx",
          <>
            And the LP Tier {view.tiers.lp.tier} wait after the 13:00 move runs to 13:15
            <Tool name="check_limits" />. That part’s fine now.
          </>,
        ),
        a(
          "kit",
          "We’d hold. Moving now costs more than it earns. If you still want it, use “Adjust the range” and sign it yourself.",
        ),
      ];
    case "hwhen":
      return [
        u(label),
        a(
          "kit",
          <>
            On its own, in five cases, and only up to the Hedge Tier cap
            <Tool name="hedge_paper" />:
          </>,
          { card: "triggers" },
        ),
        a(
          "nyx",
          `You set the target (now ${pct(view.hedge.targetRatio)} of the SOL in the LP), the cap, and on or off. “Hedge now” re-sizes right away. Anything over the Tier cap needs your signature.`,
        ),
      ];
    case "lst":
      return [
        u(label),
        a(
          "kit",
          <>
            It was sitting still. As JitoSOL it earns {pct(lst.apy, 1)} a year and still counts as SOL for your Stack
            SOL goal
            <Tool name="lst_economics" />. When the LP needs it back, an instant exit costs {pct(lst.exitFee, 1)}, so we
            only stake SOL we expect to sit for {days(lst.breakEvenDays)} or more.
          </>,
        ),
        a(
          "nyx",
          "If JitoSOL trades more than 0.5% under its pool rate on CoinGecko, we stop staking and ask you before exiting.",
        ),
      ];
    case "today":
      return [
        u(label),
        a(
          "kit",
          <>
            6 calls today across four jobs, 5 beat their baseline
            <Tool name="track_record" />.{" "}
            {view.goal.vsHold === null
              ? "The vault vs. just holding isn't measured yet"
              : `The vault is ${pct(Math.abs(view.goal.vsHold), 1)} ${view.goal.vsHold >= 0 ? "ahead of" : "behind"} just holding`}
            , and fees so far are $6.10.
          </>,
          { card: "today" },
        ),
      ];
  }
}

export function lowerLines(view: VaultView): ChatItem[] {
  return [
    u("Drop LP to Tier 1"),
    a("nyx", "Lowering is always instant. No signature needed."),
    a(
      "kit",
      `Done. LP Tier 1 now: up to ${usd(view.valueUsd * lpLimits(1).maxShare, 0)} alone per move. Bigger moves come to you. Rebalance and hedge tiers stay as they are.`,
      { card: `tier:lp:${view.tiers.lp.tier}:1:owner` },
    ),
  ];
}

export { a as agentLine, u as userLine };
