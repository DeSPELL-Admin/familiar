/**
 * The replay's tables and chart (DES-985). The tables in the body are at the mainnet pool's own fee rate (0.04%), the
 * headline numbers. The 0.20% tier counts the same mainnet volume at our devnet pool's rate, an upper bound on income
 * (the 0.20% pools trade far less), and is only in the appendix and the JSON.
 */
import type { FineLvr } from "./fine.ts";
import type { FundingInput } from "./funding.ts";
import type { ReplayResult, StrategyResult, TierResult, WindowsResult } from "./run.ts";
import { START_USD, STRATEGY_SHORT } from "./run.ts";

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
const signedUsd = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
const signed3 = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(3)}`;
const signedPct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n * 100).toFixed(2)}%`;
/** A fee rate as the tiers name it: 0.0004 → "0.04". */
const feePct = (rate: number) => String(Number((rate * 100).toFixed(4)));
/** A token price: cents for SOL, four places under $10 (JUP at $0.20, DES-991). */
const px = (n: number) => n.toFixed(Math.abs(n) < 10 ? 4 : 2);

/**
 * The report is written for SOL/USDC; on another pool (JUP/USDC, DES-991) its "SOL" is the pool's base token, while
 * JitoSOL, its ratio against SOL and a measurement quoted from the SOL/USDC pool stay SOL's.
 */
export function relabel(text: string, base: string): string {
  if (base === "SOL") return text;
  const kept = ["JitoSOL/SOL", "SOL/USDC"];
  let out = text;
  kept.forEach((k, i) => {
    out = out.replaceAll(k, `\u0000${i}\u0000`);
  });
  out = out.replace(/\bSOL\b/g, base);
  kept.forEach((k, i) => {
    out = out.replaceAll(`\u0000${i}\u0000`, k);
  });
  return out;
}

/** Notes only a pool whose base is not SOL needs, written after the relabel (they speak of SOL itself). */
function otherPoolNotes(r: ReplayResult): string[] {
  if (r.pool.base === "SOL") return [];
  return [
    `${r.pool.base} has no liquid staking token, so the LST job does not run: JitoSOL yield and stakes stay 0.`,
    `Network fees are paid in SOL and priced at SOL's price when the data was fetched, held fixed (0.00002 SOL a move, a fraction of a cent).`,
    `The hedge is a ${r.pool.base} perp short (${r.pool.base} perps trade on a few venues, far thinner than SOL's); the same 0.05% taker fee is assumed.`,
  ];
}
/** Notes that hold only when the windows section is in the report. */
export const WINDOW_NOTES = [
  "The windows use hourly candles over 180 days, the most the keyless API serves. Past 90 days CoinGecko's JitoSOL ratio is daily, so staking yield there lands in daily steps.",
  "The windows section also shows a conservative LVR: each candle's larger of the close-to-close LVR and the LVR its high and low imply (Parkinson variance). DEX candles' highs and lows include one-trade wicks, so the high-low LVR runs high: on SOL/USDC's headline days (DES-989) it was about twice the close LVR on both 15-minute and hourly candles.",
];

export const REPLAY_NOTES = [
  "The pool's active liquidity is held at one value read now (no history of it): our share of fees is L / (active L + L).",
  "No outside signals: CoinGecko keeps no open-interest or funding history, so none is ever on in the replay.",
  "③'s hedge is paper and not in the value (it is still sized and recorded in the meetings). ④ counts the short the hedge job keeps as a real SOL perp short: marked to every candle's close, a 0.05% taker fee on each change of size (an assumption), no funding (CoinGecko keeps no funding history), no collateral or liquidation modelled.",
  "The council runs on rules, without a model: Lumen scores every candidate, Nyx opposes, Kit takes each formula's best.",
  "The replay's Lumen is not Claude. Live, the formulas set the gates and Claude only picks among the options that pass and explains them; here Kit always takes each formula's best, so the replay measures the formulas, not Claude's choices.",
  "③ keeps the demo vault's tiers (LP 2, rebalance 1, hedge 1, LST 2). ④ starts every job at the top tier (Tier 3: an LP move without a swap shifts the range up to 4 widths alone and then waits 5 minutes, rebalance swaps up to 50% of the vault, the hedge covers up to 75% of the LP's SOL delta, LST stakes up to 20%); a narrower range still needs the owner at any tier, and in ④ nobody signs. ④a moves as the council does now (DES-965: no swap, the same width on the aligned ticks next to the price); ④b moves as ③c (slid anywhere onto the LP's own tokens, a test variant). No results are scored during the replay, so no tier moves.",
  "Fees stay uncollected in the position (as USDC) until a range move closes it, as on chain. A rebalance swap leaves what it buys idle: the program has no instruction that adds idle tokens to an open position.",
  "The network fee of every transaction is counted, out of the vault's idle tokens. A swap or stake with nothing idle fails, as the program's transfer would.",
  "Prices are candle closes: LVR sees only close-to-close moves, while fees count every price the candle touched inside the range. LVR is on the low side, more so for ranges that move often and on hourly candles.",
  "③a and ③b move the range without a swap (DES-965): out of range, the same width on the aligned ticks next to the price, which the LP's own tokens fill; 99.5% of that liquidity reopens and the rest stays idle; the tier limit is the shift (1/2/4 range widths). ③c is DES-985's earlier test variant: a range move swaps nothing. Its move tool offers one candidate, the current width slid onto the position's own tokens, priced by the same scorer (fees and LVR of that range, the network fee as cost, no swap, so the LP tier limit never blocks it); the council's gate is unchanged.",
  "Costs = swap fees + price impact + network fees + unstake cost. LVR is part of the value change, not a cost.",
  "vs hold = fees − LVR − costs + JitoSOL yield + real hedge + SOL exposure vs hold. The last is what holding more or less SOL than hold made as the price moved: the price path, not fee income. vs $1,000 is the final value less the starting $1,000.",
];

const HEADER =
  "| Strategy | Final value | vs $1,000 | vs hold | Fees | LVR | Costs | JitoSOL yield | Real hedge | SOL exposure vs hold | Range moves | Swaps | Stakes/unstakes | Signature requests |";
const RULE = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|";

function row(s: StrategyResult): string {
  const c = s.council;
  const requests = c ? Object.values(c.requests).reduce((a, b) => a + b, 0) : 0;
  const requestCell = c
    ? s.id === "signed"
      ? `${requests} (${c.signed} signed${c.ownerFailed > 0 ? `, ${c.ownerFailed} failed` : ""})`
      : `${requests} (unsigned)`
    : "—";
  const cells = [
    s.label,
    usd(s.finalUsd),
    `${signedUsd(s.finalUsd - START_USD)} (${signedPct(s.finalUsd / START_USD - 1)})`,
    s.id === "hold" ? "—" : `${signedUsd(s.vsHoldUsd)} (${signedPct(s.vsHoldPct)})`,
    usd(s.totals.feesUsd),
    usd(s.totals.lvrUsd),
    usd(s.costsUsd),
    usd(s.totals.stakingYieldUsd),
    isTop(s) ? signedUsd(s.hedgeUsd) : "—",
    s.id === "hold" ? "—" : signedUsd(s.exposureUsd),
    s.counts.exits > 0 ? `${s.counts.moves} (+${s.counts.exits} out)` : String(s.counts.moves),
    String(s.counts.swaps),
    `${s.counts.stakes}/${s.counts.unstakes}`,
    requestCell,
  ];
  return `| ${cells.join(" | ")} |`;
}

/** Fees − LVR − costs + staking: what the position earned beyond its SOL exposure. */
export function netIncome(s: StrategyResult): number {
  return s.totals.feesUsd - s.totals.lvrUsd - s.costsUsd + s.totals.stakingYieldUsd;
}

/** vs hold with the conservative LVR in place of the close-to-close one (hold has no LVR). */
export function vsHoldHighLow(s: StrategyResult): number {
  return s.vsHoldUsd - (s.totals.lvrConservativeUsd - s.totals.lvrUsd);
}

/** The final value less the starting $1,000. */
export function vsStart(s: StrategyResult): number {
  return s.finalUsd - START_USD;
}

/** vs $1,000 with the conservative LVR in place of the close-to-close one. */
export function vsStartHighLow(s: StrategyResult): number {
  return vsStart(s) - (s.totals.lvrConservativeUsd - s.totals.lvrUsd);
}

function isTop(s: StrategyResult): boolean {
  return s.id === "max" || s.id === "maxShift";
}

function headline(r: ReplayResult): TierResult {
  const t = r.tiers[0];
  if (!t) throw new RangeError("no tier");
  return t;
}

function by(t: TierResult, id: StrategyResult["id"]): StrategyResult | undefined {
  return t.strategies.find((s) => s.id === id);
}

function sumOver(
  windows: readonly ReplayResult[],
  tierIndex: number,
  id: StrategyResult["id"],
  f: (s: StrategyResult) => number,
): number {
  return windows.reduce((sum, w) => {
    const s = w.tiers[tierIndex]?.strategies.find((x) => x.id === id);
    return sum + (s ? f(s) : 0);
  }, 0);
}

const WINDOW_IDS = ["fixed", "council", "signed", "shift", "max", "maxShift"] as const;
const TOP_IDS = ["max", "maxShift"] as const;

/**
 * `sameSpan` is the headline replay's days rerun on the windows' hourly candles: how much the candle length alone moves
 * the numbers.
 */
export function markdownReport(
  r: ReplayResult,
  windows: WindowsResult | null = null,
  sameSpan: ReplayResult | null = null,
  fine: readonly FineLvr[] = [],
  fundings: readonly FundingInput[] = [],
): string {
  const lines: string[] = [];
  const t = headline(r);
  const minutes = r.barSec / 60;
  lines.push(
    `# Mainnet replay: Orca ${r.pool.base}/${r.pool.quote} (${r.from.slice(0, 16)}Z to ${r.to.slice(0, 16)}Z, ${r.hours.length - 1} hourly meetings, ${minutes}-minute candles)`,
  );
  lines.push("");
  lines.push(
    `$1,000 at 50% SOL, start range ${px(r.startRange.lower)}–${px(r.startRange.upper)} (the demo vault's −4.3%/+4.7%). ` +
      `SOL ${px(r.startPrice)} → ${px(r.endPrice)} (${signedPct(r.endPrice / r.startPrice - 1)}). ` +
      (Math.abs(t.tier.rate - r.pool.feeRate) < 1e-9
        ? `Fee tier ${t.tier.id}%: the mainnet pool's own rate.`
        : `Fee tier ${t.tier.id}%, not the mainnet pool's own ${feePct(r.pool.feeRate)}%: its volume counted at ${t.tier.id}%.`),
  );
  lines.push("");
  lines.push(HEADER);
  lines.push(RULE);
  for (const s of t.strategies) lines.push(row(s));
  if (by(t, "max")) lines.push("", ...topTierSection(r, windows));

  const fixed = by(t, "fixed");
  if (fixed) {
    lines.push("");
    lines.push("## Each council variant against ② the fixed-range LP");
    lines.push("");
    lines.push("| Variant | vs ② | Fees | LVR (less is better) | Costs | JitoSOL yield | Real hedge | SOL exposure |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const id of ["council", "signed", "shift", "max", "maxShift"] as const) {
      const s = by(t, id);
      if (!s) continue;
      lines.push(
        `| ${s.label} | ${signedUsd(s.vsHoldUsd - fixed.vsHoldUsd)} | ${signedUsd(s.totals.feesUsd - fixed.totals.feesUsd)} | ${signedUsd(s.totals.lvrUsd - fixed.totals.lvrUsd)} | ${signedUsd(s.costsUsd - fixed.costsUsd)} | ${signedUsd(s.totals.stakingYieldUsd - fixed.totals.stakingYieldUsd)} | ${signedUsd(s.hedgeUsd - fixed.hedgeUsd)} | ${signedUsd(s.exposureUsd - fixed.exposureUsd)} |`,
      );
    }
  }

  const council = by(t, "council");
  if (fixed && council) lines.push("", councilVsFixed(council, fixed, r.endPrice));
  lines.push("");
  lines.push("## vs hold by half (the same rules in both halves; nothing was tuned)");
  lines.push("");
  lines.push("| Strategy | First half | Second half |");
  lines.push("|---|---:|---:|");
  for (const s of t.strategies) {
    if (s.id === "hold") continue;
    lines.push(`| ${s.label} | ${signedUsd(s.halves[0])} | ${signedUsd(s.halves[1])} |`);
  }

  lines.push("");
  lines.push("## Council actions");
  lines.push("");
  lines.push(
    "| Strategy | Meetings | Agent sent (lp/rebalance/hedge/lst) | Requests (lp/rebalance/hedge/lst) | Waited | Agent sends that failed (nothing idle) |",
  );
  lines.push("|---|---:|---|---|---:|---:|");
  const per = (x: Record<string, number>) => `${x.lp}/${x.rebalance}/${x.hedge}/${x.lst}`;
  for (const s of t.strategies) {
    const c = s.council;
    if (!c) continue;
    lines.push(`| ${s.label} | ${c.meetings} | ${per(c.agent)} | ${per(c.requests)} | ${c.waiting} | ${c.failed} |`);
  }

  if (windows && windows.windows.length > 0) lines.push("", ...windowsSection(windows, 0, true));
  const check = sameSpan?.tiers[0];
  if (check && check.tier.id === t.tier.id) {
    const cell = (tier: TierResult, id: StrategyResult["id"]) => {
      const x = by(tier, id);
      return x ? signedUsd(x.vsHoldUsd) : "—";
    };
    lines.push("");
    lines.push(
      `Candle length check: the headline's days (${r.from.slice(0, 16)}Z to ${r.to.slice(0, 16)}Z) on ${(sameSpan?.barSec ?? 0) / 60}-minute candles instead of ${minutes}-minute ones, vs hold:`,
    );
    lines.push("");
    lines.push(`| Candles | ${WINDOW_IDS.map((id) => STRATEGY_SHORT[id]).join(" | ")} |`);
    lines.push(`|---|${WINDOW_IDS.map(() => "---:").join("|")}|`);
    lines.push(`| ${minutes} minutes (the headline) | ${WINDOW_IDS.map((id) => cell(t, id)).join(" | ")} |`);
    lines.push(`| ${(sameSpan?.barSec ?? 0) / 60} minutes | ${WINDOW_IDS.map((id) => cell(check, id)).join(" | ")} |`);
  }

  if (fine.length > 0) lines.push("", ...fineSection(fine));
  if (by(t, "max")) lines.push("", ...sourcesSection(r, windows, fine, fundings));

  lines.push("");
  lines.push("Notes:");
  for (const n of REPLAY_NOTES) lines.push(`- ${n}`);
  if (windows && windows.windows.length > 0) for (const n of WINDOW_NOTES) lines.push(`- ${n}`);
  lines.push("- Data provided by CoinGecko (GeckoTerminal pool candles, JitoSOL/SOL market chart).");
  const notesAfter = otherPoolNotes(r).map((n) => `- ${n}`);
  const notesEnd = lines.length;

  // Appendix: the upper bound.
  const upper = r.tiers[1];
  if (upper) {
    lines.push("");
    lines.push(
      `## Appendix: fee tier ${upper.tier.id}% — income upper bound (mainnet volume counted at ${upper.tier.id}%)`,
    );
    lines.push("");
    lines.push(
      `Not a result: a ${upper.tier.id}% pool of the same pair, where there is one, trades a small part of the ${feePct(r.pool.feeRate)}% pool's volume, so this counts income no ${upper.tier.id}% position would get.`,
    );
    lines.push("");
    lines.push(HEADER);
    lines.push(RULE);
    for (const s of upper.strategies) lines.push(row(s));
    if (windows?.windows.some((w) => w.tiers[1])) lines.push("", ...windowsSection(windows, 1, false));
  }
  const body = relabel(lines.slice(0, notesEnd).join("\n"), r.pool.base);
  const appendix = relabel(lines.slice(notesEnd).join("\n"), r.pool.base);
  return `${[body, ...notesAfter].join("\n")}${appendix ? `\n${appendix}` : ""}\n`;
}

/** One line: what made ③a differ from ② (t15z asked why it trails with its moves all waiting for a signature). */
export function councilVsFixed(council: StrategyResult, fixed: StrategyResult, endPrice: number): string {
  const gap = council.vsHoldUsd - fixed.vsHoldUsd;
  const income = netIncome(council) - netIncome(fixed);
  const swaps = council.actions.filter((a) => a.action.kind === "swap");
  const effect = swaps.reduce((sum, a) => sum + a.idleSolChange * (endPrice - a.price), 0);
  const side = (buy: boolean) => {
    const legs = swaps.filter((a) => a.idleSolChange > 0 === buy && a.idleSolChange !== 0);
    const sol = legs.reduce((sum, a) => sum + Math.abs(a.idleSolChange), 0);
    if (!(sol > 0)) return null;
    const avg = legs.reduce((sum, a) => sum + Math.abs(a.idleSolChange) * a.price, 0) / sol;
    return `${buy ? "bought" : "sold"} ${sol.toFixed(3)} SOL at $${px(avg)} on average`;
  };
  const sides = [side(true), side(false)].filter((x) => x !== null);
  const moves = council.counts.moves;
  const requests = council.council?.requests.lp ?? 0;
  const rest = gap - income - effect;
  const swapText =
    sides.length === 0
      ? "It made no rebalance swaps."
      : `Its ${swaps.length} rebalance swaps ${sides.join(" and ")} (idle tokens); SOL ended at $${px(endPrice)}, which is ${signedUsd(effect)}.`;
  return (
    `③a against ②: ${signedUsd(gap)}. ${moves} range moves landed (${requests} LP moves waited for a signature), so ` +
    `fees − LVR − costs + JitoSOL yield differ by ${signedUsd(income)}. ${swapText} The rest is ${signedUsd(rest)}.`
  );
}

function windowsSection(w: WindowsResult, tierIndex: number, full: boolean): string[] {
  const lines: string[] = [];
  const tierId = w.windows[0]?.tiers[tierIndex]?.tier.id ?? "";
  const n = w.windows.length;
  lines.push(
    `## ${full ? "" : "Appendix: "}${n} back-to-back ${w.windowDays}-day windows (${w.barSec / 60}-minute candles, fee tier ${tierId}%)`,
  );
  lines.push("");
  if (full) {
    lines.push(
      `Each window starts afresh: $1,000 at 50% SOL, the demo range around that window's first price, the same rules. vs hold, USD (%):`,
    );
    lines.push("");
  }
  const head = WINDOW_IDS.map((id) => STRATEGY_SHORT[id]).join(" | ");
  lines.push(`| Window | SOL | ① hold | ${head} |`);
  lines.push(`|---|---:|---:|${WINDOW_IDS.map(() => "---:").join("|")}|`);
  for (const r of w.windows) {
    const t = r.tiers[tierIndex];
    if (!t) continue;
    const hold = by(t, "hold");
    const cells = WINDOW_IDS.map((id) => {
      const s = by(t, id);
      return s ? `${signedUsd(s.vsHoldUsd)} (${signedPct(s.vsHoldPct)})` : "—";
    });
    lines.push(
      `| ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)} | ${signedPct(r.endPrice / r.startPrice - 1)} | ${hold ? usd(hold.finalUsd) : "—"} | ${cells.join(" | ")} |`,
    );
  }
  const totals = WINDOW_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, (s) => s.vsHoldUsd)));
  const wins = WINDOW_IDS.map((id) => {
    const won = w.windows.filter(
      (r) => (r.tiers[tierIndex]?.strategies.find((s) => s.id === id)?.vsHoldUsd ?? 0) > 0,
    ).length;
    return `${won} of ${n}`;
  });
  lines.push(`| **Total** (${n} × $1,000) | | | ${totals.join(" | ")} |`);
  lines.push(`| Windows ahead of hold | | | ${wins.join(" | ")} |`);
  const startTotals = WINDOW_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, vsStart)));
  const above = (id: StrategyResult["id"], f: (s: StrategyResult) => number) =>
    `${
      w.windows.filter((r) => {
        const s = r.tiers[tierIndex]?.strategies.find((x) => x.id === id);
        return s ? f(s) > 0 : false;
      }).length
    } of ${n}`;
  lines.push(
    `| **Total vs $1,000** (the final values less ${w.windows.length} × $1,000) | | ${signedUsd(sumOver(w.windows, tierIndex, "hold", vsStart))} | ${startTotals.join(" | ")} |`,
  );
  lines.push(
    `| Windows above $1,000 | | ${above("hold", vsStart)} | ${WINDOW_IDS.map((id) => above(id, vsStart)).join(" | ")} |`,
  );
  if (!full) return lines;

  lines.push("");
  lines.push(
    "Fees − LVR − costs + JitoSOL yield per window (the part that does not depend on holding more or less SOL than hold):",
  );
  lines.push("");
  lines.push(`| Window | ${head} | ④a real hedge | ④b real hedge | ③a LP requests (unsigned) | ③c range moves |`);
  lines.push(`|---|${WINDOW_IDS.map(() => "---:").join("|")}|---:|---:|---:|---:|`);
  for (const r of w.windows) {
    const t = r.tiers[tierIndex];
    if (!t) continue;
    const cells = WINDOW_IDS.map((id) => {
      const s = by(t, id);
      return s ? signedUsd(netIncome(s)) : "—";
    });
    lines.push(
      `| ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)} | ${cells.join(" | ")} | ${signedUsd(by(t, "max")?.hedgeUsd ?? 0)} | ${signedUsd(by(t, "maxShift")?.hedgeUsd ?? 0)} | ${by(t, "council")?.council?.requests.lp ?? 0} | ${by(t, "shift")?.counts.moves ?? 0} |`,
    );
  }
  const netTotals = WINDOW_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, netIncome)));
  const reqTotal = sumOver(w.windows, tierIndex, "council", (s) => s.council?.requests.lp ?? 0);
  const moveTotal = sumOver(w.windows, tierIndex, "shift", (s) => s.counts.moves);
  const hedgeTotals = TOP_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, (s) => s.hedgeUsd)));
  lines.push(`| **Total** | ${netTotals.join(" | ")} | ${hedgeTotals.join(" | ")} | ${reqTotal} | ${moveTotal} |`);

  lines.push("");
  lines.push(
    "Conservative LVR: each candle's larger of the close-to-close LVR and the LVR its high and low imply (Parkinson variance), since closes miss the swings inside a candle and that favours ranges that move often. vs hold with the extra LVR taken off, USD:",
  );
  lines.push("");
  lines.push(`| Window | ${head} |`);
  lines.push(`|---|${WINDOW_IDS.map(() => "---:").join("|")}|`);
  for (const r of w.windows) {
    const t = r.tiers[tierIndex];
    if (!t) continue;
    const cells = WINDOW_IDS.map((id) => {
      const s = by(t, id);
      return s ? signedUsd(vsHoldHighLow(s)) : "—";
    });
    lines.push(`| ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)} | ${cells.join(" | ")} |`);
  }
  const hlTotals = WINDOW_IDS.map((id) => sumOver(w.windows, tierIndex, id, vsHoldHighLow));
  const lvrTotals = WINDOW_IDS.map((id) => sumOver(w.windows, tierIndex, id, (s) => s.totals.lvrConservativeUsd));
  const closeLvr = WINDOW_IDS.map((id) => sumOver(w.windows, tierIndex, id, (s) => s.totals.lvrUsd));
  const rangeLvr = WINDOW_IDS.map((id) => sumOver(w.windows, tierIndex, id, (s) => s.totals.lvrHighLowUsd));
  const hlWins = WINDOW_IDS.map(
    (id) =>
      w.windows.filter((r) => {
        const s = r.tiers[tierIndex]?.strategies.find((x) => x.id === id);
        return s ? vsHoldHighLow(s) > 0 : false;
      }).length,
  );
  lines.push(`| **Total**, vs hold | ${hlTotals.map(signedUsd).join(" | ")} |`);
  lines.push(`| LVR: conservative | ${lvrTotals.map(usd).join(" | ")} |`);
  lines.push(`| LVR: closes only (the tables above) | ${closeLvr.map(usd).join(" | ")} |`);
  lines.push(`| LVR: high-low only | ${rangeLvr.map(usd).join(" | ")} |`);
  lines.push(`| Windows ahead of hold | ${hlWins.map((x) => `${x} of ${n}`).join(" | ")} |`);
  lines.push(
    `| **Total vs $1,000**, conservative LVR | ${WINDOW_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, vsStartHighLow))).join(" | ")} |`,
  );
  lines.push(`| Windows above $1,000 | ${WINDOW_IDS.map((id) => above(id, vsStartHighLow)).join(" | ")} |`);
  const i3c = WINDOW_IDS.indexOf("shift");
  const i2 = WINDOW_IDS.indexOf("fixed");
  const c = hlTotals[i3c] ?? 0;
  const f = hlTotals[i2] ?? 0;
  const cWins = w.windows.filter((r) => {
    const t = r.tiers[tierIndex];
    const sc = t ? by(t, "shift") : undefined;
    const sf = t ? by(t, "fixed") : undefined;
    return sc && sf ? vsHoldHighLow(sc) > vsHoldHighLow(sf) : false;
  }).length;
  lines.push("");
  lines.push(
    `With the conservative LVR, ③c ${c > 0 ? "beats" : "trails"} hold by ${signedUsd(c)} over the ${n} windows (ahead in ${hlWins[i3c]} of ${n}) and ${c > f ? "beats" : "trails"} ② by ${signedUsd(c - f)} (ahead of ② in ${cWins} of ${n}).`,
  );
  return lines;
}

const COLORS: Record<string, string> = {
  fixed: "#a0522d",
  council: "#2f6fbf",
  signed: "#1b9e77",
  shift: "#9b59b6",
  max: "#d62728",
  maxShift: "#e6a100",
};

/** Round tick values covering [lo, hi]: steps of 1, 2 or 5 times a power of ten. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-9; v += step)
    out.push(Number((Math.round(v / step) * step).toPrecision(12)));
  if ((out.at(-1) ?? lo) < hi) out.push(Number(((out.at(-1) ?? lo) + step).toPrecision(12)));
  return out;
}

/** One SVG: SOL price on top, each strategy's value minus hold's below, at the headline fee tier. */
export function chartSvg(r: ReplayResult): string {
  const tier = r.tiers[0];
  if (!tier) throw new RangeError("no tier");
  const hold = tier.strategies.find((s) => s.id === "hold");
  if (!hold) throw new RangeError("no hold");
  const W = 1000;
  const pad = { l: 64, r: 150 };
  const top = { y: 80, h: 150 };
  const bottom = { y: top.y + top.h + 56, h: 300 };
  const legendY = bottom.y + bottom.h + 48;
  const legendRows = Math.ceil(tier.strategies.length / 2);
  const H = legendY + legendRows * 20 + 12;
  const n = r.hours.length;
  const x = (i: number) => pad.l + (i / Math.max(1, n - 1)) * (W - pad.l - pad.r);
  const lines = tier.strategies.filter((s) => s.id !== "hold");
  const diffs = lines.map((s) => s.series.map((v, i) => v - (hold.series[i] ?? v)));
  const dTicks = niceTicks(Math.min(0, ...diffs.flat()), Math.max(0, ...diffs.flat()), 8);
  const dlo = dTicks[0] ?? 0;
  const dhi = dTicks.at(-1) ?? 1;
  const yd = (v: number) => bottom.y + bottom.h - ((v - dlo) / (dhi - dlo || 1)) * bottom.h;
  const pTicks = niceTicks(Math.min(...r.prices), Math.max(...r.prices), 4);
  const plo = pTicks[0] ?? 0;
  const phi = pTicks.at(-1) ?? 1;
  const yp = (v: number) => top.y + top.h - ((v - plo) / (phi - plo || 1)) * top.h;
  const path = (ys: number[]) => ys.map((y, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y.toFixed(1)}`).join("");
  const right = W - pad.r;
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, system-ui, sans-serif" font-size="12" fill="#222">`,
  );
  out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  out.push(
    `<text x="${pad.l}" y="24" font-size="15" font-weight="600">Mainnet replay · Orca ${r.pool.base}/${r.pool.quote} · ${r.from.slice(0, 10)} to ${r.to.slice(0, 10)} · fee tier ${tier.tier.id}%</text>`,
  );
  out.push(
    `<text x="${pad.l}" y="42" fill="#666">$1,000 at 50% SOL, same start range. Data provided by CoinGecko.</text>`,
  );
  // price panel
  out.push(`<text x="${pad.l}" y="${top.y - 8}" font-weight="600">SOL price (USDC)</text>`);
  for (const v of pTicks) {
    out.push(`<line x1="${pad.l}" x2="${right}" y1="${yp(v)}" y2="${yp(v)}" stroke="#eee"/>`);
    out.push(`<text x="${pad.l - 8}" y="${yp(v) + 4}" text-anchor="end" fill="#666">${v}</text>`);
  }
  out.push(`<path d="${path(r.prices.map(yp))}" fill="none" stroke="#444" stroke-width="1.2"/>`);
  // difference panel
  out.push(`<text x="${pad.l}" y="${bottom.y - 10}" font-weight="600">Value minus ① hold (USD)</text>`);
  for (const v of dTicks) {
    out.push(
      `<line x1="${pad.l}" x2="${right}" y1="${yd(v)}" y2="${yd(v)}" stroke="${v === 0 ? "#999" : "#eee"}"${v === 0 ? ' stroke-dasharray="4 3"' : ""}/>`,
    );
    out.push(`<text x="${pad.l - 8}" y="${yd(v) + 4}" text-anchor="end" fill="#666">${v}</text>`);
  }
  lines.forEach((s, i) => {
    const d = diffs[i] ?? [];
    const color = COLORS[s.id] ?? "#000";
    out.push(`<path d="${path(d.map(yd))}" fill="none" stroke="${color}" stroke-width="1.6"/>`);
  });
  // end labels, spread so they do not overlap
  const ends = lines.map((s, i) => ({ s, v: (diffs[i] ?? []).at(-1) ?? 0 })).sort((a, b) => yd(a.v) - yd(b.v));
  let lastY = Number.NEGATIVE_INFINITY;
  for (const e of ends) {
    const y = Math.max(yd(e.v) + 4, lastY + 15);
    lastY = y;
    const short = STRATEGY_SHORT[e.s.id];
    out.push(
      `<text x="${right + 6}" y="${y}" fill="${COLORS[e.s.id] ?? "#000"}" font-weight="600">${short} ${signedUsd(e.v)}</text>`,
    );
  }
  // x axis: a date every few days
  const step = Math.max(1, Math.round(n / 8));
  for (let i = 0; i < n; i += step) {
    const label = (r.hours[i] ?? "").slice(5, 10);
    out.push(
      `<line x1="${x(i)}" x2="${x(i)}" y1="${bottom.y + bottom.h}" y2="${bottom.y + bottom.h + 4}" stroke="#999"/>`,
    );
    out.push(`<text x="${x(i)}" y="${bottom.y + bottom.h + 18}" text-anchor="middle" fill="#666">${label}</text>`);
  }
  // legend, two rows
  const items: { label: string; color: string; dash: boolean }[] = [
    { label: hold.label, color: "#999", dash: true },
    ...lines.map((s) => ({ label: s.label, color: COLORS[s.id] ?? "#000", dash: false })),
  ];
  items.forEach((it, i) => {
    const lx = pad.l + (i % 2) * 380;
    const ly = legendY + Math.floor(i / 2) * 20;
    out.push(
      `<line x1="${lx}" x2="${lx + 20}" y1="${ly - 4}" y2="${ly - 4}" stroke="${it.color}" stroke-width="2"${it.dash ? ' stroke-dasharray="4 3"' : ""}/>`,
    );
    out.push(`<text x="${lx + 26}" y="${ly}">${escapeXml(it.label)}</text>`);
  });
  out.push("</svg>");
  return `${relabel(out.join("\n"), r.pool.base)}\n`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** DES-989: the top tier's answer, against the $1,000 it started with and against hold, close and conservative LVR. */
function topTierSection(r: ReplayResult, windows: WindowsResult | null): string[] {
  const lines: string[] = [];
  const t = headline(r);
  lines.push("## ④ The top tier: does it gain?");
  lines.push("");
  lines.push(
    "Every job at Tier 3, nobody signing what is still over it, the hedge counted as a real short. Each cell is with the close LVR (the value) / with the conservative LVR.",
  );
  lines.push("");
  lines.push("| Span | SOL | ① hold vs $1,000 | ④a vs $1,000 | ④a vs hold | ④b vs $1,000 | ④b vs hold |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  const pair = (a: number, b: number) => `${signedUsd(a)} / ${signedUsd(b)}`;
  const cells = (tier: TierResult) =>
    TOP_IDS.map((id) => {
      const s = by(tier, id);
      return s ? `${pair(vsStart(s), vsStartHighLow(s))} | ${pair(s.vsHoldUsd, vsHoldHighLow(s))}` : "— | —";
    }).join(" | ");
  const holdCell = (tier: TierResult) => {
    const h = by(tier, "hold");
    return h ? signedUsd(vsStart(h)) : "—";
  };
  lines.push(
    `| Headline ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)} (${r.barSec / 60}-minute) | ${signedPct(r.endPrice / r.startPrice - 1)} | ${holdCell(t)} | ${cells(t)} |`,
  );
  const ws = windows?.windows ?? [];
  for (const w of ws) {
    const wt = w.tiers[0];
    if (!wt) continue;
    lines.push(
      `| Window ${w.from.slice(0, 10)} – ${w.to.slice(0, 10)} (${w.barSec / 60}-minute) | ${signedPct(w.endPrice / w.startPrice - 1)} | ${holdCell(wt)} | ${cells(wt)} |`,
    );
  }
  if (ws.length > 0) {
    const tot = TOP_IDS.map(
      (id) =>
        `${pair(sumOver(ws, 0, id, vsStart), sumOver(ws, 0, id, vsStartHighLow))} | ${pair(
          sumOver(ws, 0, id, (s) => s.vsHoldUsd),
          sumOver(ws, 0, id, vsHoldHighLow),
        )}`,
    ).join(" | ");
    lines.push(`| **${ws.length} windows, total** | | ${signedUsd(sumOver(ws, 0, "hold", vsStart))} | ${tot} |`);
  }
  lines.push("");
  const per = (x: Record<string, number>) => `${x.lp}/${x.rebalance}/${x.hedge}/${x.lst}`;
  for (const id of TOP_IDS) {
    const s = by(t, id);
    if (!s?.council) continue;
    const count = (f: (x: StrategyResult) => boolean) =>
      ws.filter((w) => {
        const x = w.tiers[0] ? by(w.tiers[0], id) : undefined;
        return x ? f(x) : false;
      }).length;
    const windowRequests: Record<string, number> = { lp: 0, rebalance: 0, hedge: 0, lst: 0 };
    for (const w of ws) {
      const c = w.tiers[0] ? by(w.tiers[0], id)?.council : null;
      if (!c) continue;
      for (const [job, n] of Object.entries(c.requests)) windowRequests[job] = (windowRequests[job] ?? 0) + n;
    }
    lines.push(
      `${STRATEGY_SHORT[id]}: signature requests left ${per(s.council.requests)} (lp/rebalance/hedge/lst) on the headline, ${per(windowRequests)} over the windows.` +
        (ws.length > 0
          ? ` Over the ${ws.length} windows it ends above $1,000 in ${count((x) => vsStart(x) > 0)} (${count((x) => vsStartHighLow(x) > 0)} with the conservative LVR) and ahead of hold in ${count((x) => x.vsHoldUsd > 0)} (${count((x) => vsHoldHighLow(x) > 0)}).`
          : ""),
    );
    lines.push("");
  }
  lines.pop();
  return lines;
}

/** DES-989: the replay's LVR against the same positions' LVR on finer candles. */
function fineSection(fine: readonly FineLvr[]): string[] {
  const lines: string[] = [];
  lines.push("## LVR on finer candles");
  lines.push("");
  lines.push(
    "The same positions (each strategy's liquidity and range as it moved), their close-to-close LVR measured again on the finest keyless candles. Finer closes see the swings inside a candle, but also bounce trade to trade, which is not arbitrage: the noise-corrected column scales the finer LVR by the realized variance on the replay's candles over the one on the finer candles.",
  );
  lines.push("");
  lines.push("| Span | Candles | Realized variance | Lag-1 autocorrelation | Noise factor |");
  lines.push("|---|---|---:|---:|---:|");
  for (const f of fine) {
    lines.push(
      `| ${f.span} | ${f.replayBarSec / 60}-minute (replay) | ${f.replay.variance.toFixed(4)} | ${signed3(f.replay.lag1)} | |`,
    );
    lines.push(
      `| ${f.span} | ${f.fineBarSec / 60}-minute | ${f.finer.variance.toFixed(4)} | ${signed3(f.finer.lag1)} | ${f.noiseFactor.toFixed(3)} |`,
    );
  }
  lines.push("");
  lines.push(
    "| Span | Strategy | Close LVR (replay candles) | Close LVR (finer) | Finer, noise-corrected | High-low LVR | Conservative LVR | vs $1,000, corrected LVR | vs hold, corrected LVR |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const f of fine) {
    for (const row of f.rows) {
      const swap = row.corrected - row.close;
      lines.push(
        `| ${f.span} (${f.replayBarSec / 60}-minute → ${f.fineBarSec / 60}-minute) | ${STRATEGY_SHORT[row.id]} | ${usd(row.close)} | ${usd(row.fine)} | ${usd(row.corrected)} | ${usd(row.highLow)} | ${usd(row.conservative)} | ${signedUsd(row.vsStart - swap)} | ${signedUsd(row.vsHold - swap)} |`,
      );
    }
  }
  lines.push("");
  for (const f of fine) {
    const close = f.rows.reduce((a, x) => a + x.close, 0);
    const cons = f.rows.reduce((a, x) => a + x.conservative, 0);
    const raw = f.rows.reduce((a, x) => a + x.fine, 0);
    const fixed = f.rows.reduce((a, x) => a + x.corrected, 0);
    const nearer = Math.abs(fixed - close) <= Math.abs(fixed - cons) ? "the close LVR" : "the conservative LVR";
    lines.push(
      `${f.span}, all strategies: the ${f.fineBarSec / 60}-minute LVR is ${usd(raw)} (${(raw / (close || 1)).toFixed(2)}× the ${f.replayBarSec / 60}-minute close LVR), ${usd(fixed)} noise-corrected: ${(fixed / (close || 1)).toFixed(2)}× the close LVR (${usd(close)}) and ${(fixed / (cons || 1)).toFixed(2)}× the conservative (${usd(cons)}), nearer ${nearer}.`,
    );
  }
  return lines;
}

/**
 * DES-989: where ④a's gain comes from, with the noise-corrected finer LVR in place of the close one: fee income, LVR,
 * the real hedge, staking, costs and the SOL exposure (the price path). And what a recent funding rate would add.
 */
function sourcesSection(
  r: ReplayResult,
  windows: WindowsResult | null,
  fine: readonly FineLvr[],
  fundings: readonly FundingInput[],
): string[] {
  // The table's funding column takes the first rate; the sensitivity lines give every one.
  const funding = fundings[0] ?? null;
  const lines: string[] = [];
  const id = "max" as const;
  lines.push(`## ${STRATEGY_SHORT[id]} by source`);
  lines.push("");
  lines.push(
    `vs hold = fees − LVR − costs + JitoSOL yield + real hedge + SOL exposure, ${fine.length > 0 ? "with the LVR measured on the finest candles and noise-corrected (the section above)" : "with the close LVR (no finer candles given)"}. vs $1,000 adds hold's own change. The hedge and the SOL exposure are the price's direction; fees − LVR is the range's income.`,
  );
  lines.push("");
  const fundingHead = funding ? " | Funding at the recent rate |" : " |";
  lines.push(
    `| Span | SOL | ① hold vs $1,000 | Fees | ${fine.length > 0 ? "LVR (corrected)" : "LVR (close)"} | Fees − LVR | Real hedge | JitoSOL | Costs | SOL exposure vs hold | vs hold | vs $1,000${fundingHead}`,
  );
  lines.push(`|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:${funding ? "|---:" : ""}|`);
  const sum = { hold: 0, fees: 0, lvr: 0, hedge: 0, yield: 0, costs: 0, exposure: 0, funding: 0 };
  const rowOf = (label: string, x: ReplayResult, lvr: number | null, add: boolean) => {
    const tier = x.tiers[0];
    const s = tier ? by(tier, id) : undefined;
    const h = tier ? by(tier, "hold") : undefined;
    if (!s || !h) return;
    const L = lvr ?? s.totals.lvrUsd;
    const holdChange = vsStart(h);
    const vsHold = s.totals.feesUsd - L - s.costsUsd + s.totals.stakingYieldUsd + s.hedgeUsd + s.exposureUsd;
    const fund = funding ? funding.fundingHourly * s.totals.hedgeNotionalHours : 0;
    if (add) {
      sum.hold += holdChange;
      sum.fees += s.totals.feesUsd;
      sum.lvr += L;
      sum.hedge += s.hedgeUsd;
      sum.yield += s.totals.stakingYieldUsd;
      sum.costs += s.costsUsd;
      sum.exposure += s.exposureUsd;
      sum.funding += fund;
    }
    lines.push(
      `| ${label} | ${signedPct(x.endPrice / x.startPrice - 1)} | ${signedUsd(holdChange)} | ${usd(s.totals.feesUsd)} | ${usd(L)} | ${signedUsd(s.totals.feesUsd - L)} | ${signedUsd(s.hedgeUsd)} | ${signedUsd(s.totals.stakingYieldUsd)} | ${usd(s.costsUsd)} | ${signedUsd(s.exposureUsd)} | ${signedUsd(vsHold)} | ${signedUsd(holdChange + vsHold)}${funding ? ` | ${signedUsd(fund)}` : ""} |`,
    );
  };
  const finest = (span: string) =>
    [...fine].filter((f) => f.span === span).sort((a, b) => a.fineBarSec - b.fineBarSec)[0];
  const corrected = (f: FineLvr | undefined, from: string): number | null => {
    const v = f?.byResult.find((b) => b.from === from)?.fine[id];
    return f && v !== undefined ? v * f.noiseFactor : null;
  };
  const head = finest("Headline");
  rowOf(
    `Headline ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)}${head ? ` (LVR on ${head.fineBarSec / 60}-minute)` : " (close LVR)"}`,
    r,
    corrected(head, r.from),
    false,
  );
  const ws = windows?.windows ?? [];
  const wf = fine.find((f) => f.span !== "Headline");
  for (const w of ws) {
    rowOf(
      `Window ${w.from.slice(0, 10)} – ${w.to.slice(0, 10)}${wf ? ` (LVR on ${wf.fineBarSec / 60}-minute)` : " (close LVR)"}`,
      w,
      corrected(wf, w.from),
      true,
    );
  }
  if (ws.length > 0) {
    const vsHold = sum.fees - sum.lvr - sum.costs + sum.yield + sum.hedge + sum.exposure;
    lines.push(
      `| **${ws.length} windows, total** | | ${signedUsd(sum.hold)} | ${usd(sum.fees)} | ${usd(sum.lvr)} | ${signedUsd(sum.fees - sum.lvr)} | ${signedUsd(sum.hedge)} | ${signedUsd(sum.yield)} | ${usd(sum.costs)} | ${signedUsd(sum.exposure)} | ${signedUsd(vsHold)} | ${signedUsd(sum.hold + vsHold)}${funding ? ` | ${signedUsd(sum.funding)}` : ""} |`,
    );
    lines.push("");
    lines.push(
      `Over the ${ws.length} windows ${STRATEGY_SHORT[id]} is ${signedUsd(vsHold)} against hold: fees − LVR ${signedUsd(sum.fees - sum.lvr)}, the hedge ${signedUsd(sum.hedge)}, the SOL exposure ${signedUsd(sum.exposure)}, staking ${signedUsd(sum.yield)}, costs ${signedUsd(-sum.costs)}.`,
    );
  }
  if (fundings.length > 0) {
    lines.push("");
    lines.push(
      "Funding sensitivity: the replay's hedge earns no funding (no history). Positive funding is longs paying shorts, so a short earns it.",
    );
    lines.push("");
  }
  const t = r.tiers[0];
  let largest = 0;
  for (const f of fundings) {
    const parts = TOP_IDS.map((x) => {
      const s = t ? by(t, x) : undefined;
      const headUsd = s ? f.fundingHourly * s.totals.hedgeNotionalHours : 0;
      const winUsd = sumOver(ws, 0, x, (y) => f.fundingHourly * y.totals.hedgeNotionalHours);
      // Compared with the windows' total below, so the windows' total only.
      if (x === id) largest = Math.max(largest, Math.abs(winUsd));
      return `${STRATEGY_SHORT[x]} ${signedUsd(headUsd)} on the headline${ws.length > 0 ? ` and ${signedUsd(winUsd)} over the ${ws.length} windows` : ""}`;
    });
    const rate = `${f.fundingHourly < 0 ? "−" : ""}${Math.abs(f.fundingHourly * 100).toFixed(5)}%`;
    lines.push(`- At ${rate} an hour (${f.label}): ${parts.join("; ")}.`);
  }
  if (fundings.length > 0 && ws.length > 0) {
    const vsHold = sum.fees - sum.lvr - sum.costs + sum.yield + sum.hedge + sum.exposure;
    lines.push("");
    lines.push(
      `The largest moves ${STRATEGY_SHORT[id]}'s ${ws.length} windows by ${usd(largest)}, against ${signedUsd(vsHold)} vs hold over the ${ws.length} windows: ${largest < Math.abs(vsHold) / 10 ? "too small to change the answer" : "enough to matter"}.`,
    );
  }
  return lines;
}
