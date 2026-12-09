/**
 * The replay's tables and chart (DES-985). The tables in the body are at the mainnet pool's own fee rate (0.04%), the
 * headline numbers. The 0.20% tier counts the same mainnet volume at our devnet pool's rate, an upper bound on income
 * (the 0.20% pools trade far less), and is only in the appendix and the JSON.
 */
import type { ReplayResult, StrategyResult, TierResult, WindowsResult } from "./run.ts";
import { STRATEGY_SHORT } from "./run.ts";

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
const signedUsd = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
const signedPct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n * 100).toFixed(2)}%`;

/** Notes that hold only when the windows section is in the report. */
export const WINDOW_NOTES = [
  "The windows use hourly candles over 180 days, the most the keyless API serves. Past 90 days CoinGecko's JitoSOL ratio is daily, so staking yield there lands in daily steps.",
  "The windows section also shows a conservative LVR: each candle's larger of the close-to-close LVR and the LVR its high and low imply (Parkinson variance). DEX candles' highs and lows include one-trade wicks, so the high-low LVR runs high: on the headline's days it is about twice the close LVR on both 15-minute and hourly candles.",
];

export const REPLAY_NOTES = [
  "The pool's active liquidity is held at one value read now (no history of it): our share of fees is L / (active L + L).",
  "No outside signals: CoinGecko keeps no open-interest or funding history, so none is ever on in the replay.",
  "The paper hedge is not in the value: it is paper only (it is still sized and recorded in the meetings).",
  "The council runs on rules, without a model: Lumen scores every candidate, Nyx opposes, Kit takes each formula's best.",
  "Tiers stay at the demo vault's (LP 2, rebalance 1, hedge 1, LST 2); no results are scored during the replay.",
  "Fees stay uncollected in the position (as USDC) until a range move closes it, as on chain. A rebalance swap leaves what it buys idle: the program has no instruction that adds idle tokens to an open position.",
  "The network fee of every transaction is counted, out of the vault's idle tokens. A swap or stake with nothing idle fails, as the program's transfer would.",
  "Prices are candle closes: LVR sees only close-to-close moves, while fees count every price the candle touched inside the range. LVR is on the low side, more so for ranges that move often and on hourly candles.",
  "③a and ③b move the range without a swap (DES-965): out of range, the same width on the aligned ticks next to the price, which the LP's own tokens fill; 99.5% of that liquidity reopens and the rest stays idle; the tier limit is the shift (1/2/4 range widths). ③c is DES-985's earlier test variant: a range move swaps nothing. Its move tool offers one candidate, the current width slid onto the position's own tokens, priced by the same scorer (fees and LVR of that range, the network fee as cost, no swap, so the LP tier limit never blocks it); the council's gate is unchanged.",
  "Costs = swap fees + price impact + network fees + unstake cost. LVR is part of the value change, not a cost.",
  "vs hold = fees − LVR − costs + JitoSOL yield + SOL exposure vs hold. The last is what holding more or less SOL than hold made as the price moved: the price path, not fee income.",
];

const HEADER =
  "| Strategy | Final value | vs hold | Fees | LVR | Costs | JitoSOL yield | SOL exposure vs hold | Range moves | Swaps | Stakes/unstakes | Signature requests |";
const RULE = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|";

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
    s.id === "hold" ? "—" : `${signedUsd(s.vsHoldUsd)} (${signedPct(s.vsHoldPct)})`,
    usd(s.totals.feesUsd),
    usd(s.totals.lvrUsd),
    usd(s.costsUsd),
    usd(s.totals.stakingYieldUsd),
    s.id === "hold" ? "—" : signedUsd(s.exposureUsd),
    String(s.counts.moves),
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

const WINDOW_IDS = ["fixed", "council", "signed", "shift"] as const;

/**
 * `sameSpan` is the headline replay's days rerun on the windows' hourly candles: how much the candle length alone moves
 * the numbers.
 */
export function markdownReport(
  r: ReplayResult,
  windows: WindowsResult | null = null,
  sameSpan: ReplayResult | null = null,
): string {
  const lines: string[] = [];
  const t = headline(r);
  const minutes = r.barSec / 60;
  lines.push(
    `# Mainnet replay: Orca SOL/USDC (${r.from.slice(0, 16)}Z to ${r.to.slice(0, 16)}Z, ${r.hours.length - 1} hourly meetings, ${minutes}-minute candles)`,
  );
  lines.push("");
  lines.push(
    `$1,000 at 50% SOL, start range ${r.startRange.lower.toFixed(2)}–${r.startRange.upper.toFixed(2)} (the demo vault's −4.3%/+4.7%). ` +
      `SOL ${r.startPrice.toFixed(2)} → ${r.endPrice.toFixed(2)} (${signedPct(r.endPrice / r.startPrice - 1)}). ` +
      `Fee tier ${t.tier.id}%: the mainnet pool's own rate.`,
  );
  lines.push("");
  lines.push(HEADER);
  lines.push(RULE);
  for (const s of t.strategies) lines.push(row(s));

  const fixed = by(t, "fixed");
  if (fixed) {
    lines.push("");
    lines.push("## Each council variant against ② the fixed-range LP");
    lines.push("");
    lines.push("| Variant | vs ② | Fees | LVR (less is better) | Costs | JitoSOL yield | SOL exposure |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const id of ["council", "signed", "shift"] as const) {
      const s = by(t, id);
      if (!s) continue;
      lines.push(
        `| ${s.label} | ${signedUsd(s.vsHoldUsd - fixed.vsHoldUsd)} | ${signedUsd(s.totals.feesUsd - fixed.totals.feesUsd)} | ${signedUsd(s.totals.lvrUsd - fixed.totals.lvrUsd)} | ${signedUsd(s.costsUsd - fixed.costsUsd)} | ${signedUsd(s.totals.stakingYieldUsd - fixed.totals.stakingYieldUsd)} | ${signedUsd(s.exposureUsd - fixed.exposureUsd)} |`,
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

  lines.push("");
  lines.push("Notes:");
  for (const n of REPLAY_NOTES) lines.push(`- ${n}`);
  if (windows && windows.windows.length > 0) for (const n of WINDOW_NOTES) lines.push(`- ${n}`);
  lines.push("- Data provided by CoinGecko (GeckoTerminal pool candles, JitoSOL/SOL market chart).");

  // Appendix: the upper bound.
  const upper = r.tiers[1];
  if (upper) {
    lines.push("");
    lines.push(
      `## Appendix: fee tier ${upper.tier.id}% — income upper bound (mainnet volume counted at ${upper.tier.id}%)`,
    );
    lines.push("");
    lines.push(
      `Not a result: the ${upper.tier.id}% pools trade a small part of the 0.04% pool's volume, so this counts income no ${upper.tier.id}% position would get.`,
    );
    lines.push("");
    lines.push(HEADER);
    lines.push(RULE);
    for (const s of upper.strategies) lines.push(row(s));
    if (windows?.windows.some((w) => w.tiers[1])) lines.push("", ...windowsSection(windows, 1, false));
  }
  return `${lines.join("\n")}\n`;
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
    return `${buy ? "bought" : "sold"} ${sol.toFixed(3)} SOL at $${avg.toFixed(2)} on average`;
  };
  const sides = [side(true), side(false)].filter((x) => x !== null);
  const moves = council.counts.moves;
  const requests = council.council?.requests.lp ?? 0;
  const rest = gap - income - effect;
  const swapText =
    sides.length === 0
      ? "It made no rebalance swaps."
      : `Its ${swaps.length} rebalance swaps ${sides.join(" and ")} (idle tokens); SOL ended at $${endPrice.toFixed(2)}, which is ${signedUsd(effect)}.`;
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
  if (!full) return lines;

  lines.push("");
  lines.push(
    "Fees − LVR − costs + JitoSOL yield per window (the part that does not depend on holding more or less SOL than hold):",
  );
  lines.push("");
  lines.push(`| Window | ${head} | ③a LP requests (unsigned) | ③c range moves |`);
  lines.push(`|---|${WINDOW_IDS.map(() => "---:").join("|")}|---:|---:|`);
  for (const r of w.windows) {
    const t = r.tiers[tierIndex];
    if (!t) continue;
    const cells = WINDOW_IDS.map((id) => {
      const s = by(t, id);
      return s ? signedUsd(netIncome(s)) : "—";
    });
    lines.push(
      `| ${r.from.slice(0, 10)} – ${r.to.slice(0, 10)} | ${cells.join(" | ")} | ${by(t, "council")?.council?.requests.lp ?? 0} | ${by(t, "shift")?.counts.moves ?? 0} |`,
    );
  }
  const netTotals = WINDOW_IDS.map((id) => signedUsd(sumOver(w.windows, tierIndex, id, netIncome)));
  const reqTotal = sumOver(w.windows, tierIndex, "council", (s) => s.council?.requests.lp ?? 0);
  const moveTotal = sumOver(w.windows, tierIndex, "shift", (s) => s.counts.moves);
  lines.push(`| **Total** | ${netTotals.join(" | ")} | ${reqTotal} | ${moveTotal} |`);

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
  const H = legendY + 52;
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
    `<text x="${pad.l}" y="24" font-size="15" font-weight="600">Mainnet replay · Orca SOL/USDC · ${r.from.slice(0, 10)} to ${r.to.slice(0, 10)} · fee tier ${tier.tier.id}%</text>`,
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
  return `${out.join("\n")}\n`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
