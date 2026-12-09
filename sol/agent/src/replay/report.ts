/**
 * The replay's table and chart (DES-985). The first table is the mainnet pool's own fee rate (0.04%), the headline
 * numbers; the 0.20% table counts the same mainnet volume at our devnet pool's rate, an upper bound on income (the
 * 0.20% pools trade far less).
 */
import type { ReplayResult, StrategyResult, TierResult } from "./run.ts";

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
const signedUsd = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
const signedPct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n * 100).toFixed(2)}%`;

export const REPLAY_NOTES = [
  "The pool's active liquidity is held at one value read now (no history of it): our share of fees is L / (active L + L).",
  "No outside signals: CoinGecko keeps no open-interest or funding history, so none is ever on in the replay.",
  "The paper hedge is not in the value: it is paper only (it is still sized and recorded in the meetings).",
  "The council runs on rules, without a model: Lumen scores every candidate, Nyx opposes, Kit takes each formula's best.",
  "Tiers stay at the demo vault's (LP 2, rebalance 1, hedge 1, LST 2); no results are scored during the replay.",
  "Fees are paid out as USDC and sit idle; the network fee of every transaction is counted.",
  "Prices are 15-minute closes: moves inside a bar are not seen, so LVR here is on the low side.",
];

function tierTitle(t: TierResult, first: boolean): string {
  return first
    ? `Fee tier ${t.tier.id}% — the mainnet pool's own rate (headline)`
    : `Fee tier ${t.tier.id}% — income upper bound (mainnet volume counted at ${t.tier.id}%)`;
}

function row(s: StrategyResult): string {
  const c = s.council;
  const requests = c ? Object.values(c.requests).reduce((a, b) => a + b, 0) : 0;
  const requestCell = c ? (s.id === "signed" ? `${requests} (all signed)` : `${requests} (unsigned)`) : "—";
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

export function markdownReport(r: ReplayResult): string {
  const lines: string[] = [];
  lines.push(
    `# Mainnet replay: Orca SOL/USDC (${r.from.slice(0, 16)}Z to ${r.to.slice(0, 16)}Z, ${r.hours.length - 1} hourly meetings)`,
  );
  lines.push("");
  lines.push(
    `$1,000 at 50% SOL, start range ${r.startRange.lower.toFixed(2)}–${r.startRange.upper.toFixed(2)} (the demo vault's −4.3%/+4.7%). ` +
      `SOL ${r.startPrice.toFixed(2)} → ${r.endPrice.toFixed(2)} (${signedPct(r.endPrice / r.startPrice - 1)}).`,
  );
  r.tiers.forEach((t, i) => {
    lines.push("");
    lines.push(`## ${tierTitle(t, i === 0)}`);
    lines.push("");
    lines.push(
      "| Strategy | Final value | vs hold | Fees | LVR | Costs | JitoSOL yield | SOL exposure vs hold | Range moves | Swaps | Stakes/unstakes | Signature requests |",
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const s of t.strategies) lines.push(row(s));
  });
  lines.push("");
  lines.push("## vs hold by half (the same rules in both halves; nothing was tuned)");
  lines.push("");
  lines.push("| Fee tier | Strategy | First half | Second half |");
  lines.push("|---|---|---:|---:|");
  for (const t of r.tiers) {
    for (const s of t.strategies) {
      if (s.id === "hold") continue;
      lines.push(`| ${t.tier.id}% | ${s.label} | ${signedUsd(s.halves[0])} | ${signedUsd(s.halves[1])} |`);
    }
  }
  lines.push("");
  lines.push("## Council actions");
  lines.push("");
  lines.push(
    "| Fee tier | Strategy | Meetings | Agent sent (lp/rebalance/hedge/lst) | Requests (lp/rebalance/hedge/lst) | Waited |",
  );
  lines.push("|---|---|---:|---|---|---:|");
  for (const t of r.tiers) {
    for (const s of t.strategies) {
      const c = s.council;
      if (!c) continue;
      const per = (x: Record<string, number>) => `${x.lp}/${x.rebalance}/${x.hedge}/${x.lst}`;
      lines.push(
        `| ${t.tier.id}% | ${s.label} | ${c.meetings} | ${per(c.agent)} | ${per(c.requests)} | ${c.waiting} |`,
      );
    }
  }
  lines.push("");
  lines.push("Notes:");
  for (const n of REPLAY_NOTES) lines.push(`- ${n}`);
  lines.push(
    "- Costs = swap fees + price impact + network fees + unstake cost. LVR is part of the value change, not a cost.",
  );
  lines.push("- Data provided by CoinGecko (GeckoTerminal pool candles, JitoSOL/SOL market chart).");
  return `${lines.join("\n")}\n`;
}

const COLORS: Record<string, string> = {
  fixed: "#a0522d",
  council: "#2f6fbf",
  signed: "#1b9e77",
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
    const short = e.s.id === "fixed" ? "②" : e.s.id === "council" ? "③a" : "③b";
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
