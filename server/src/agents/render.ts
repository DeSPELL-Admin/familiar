/**
 * A plain HTML view of a meeting record, with the tool that produced each number next to it. Used by the demo and for
 * checking meetings by eye until the meeting screen (T13) exists.
 */
import type {
  CandidateScore,
  Fact,
  MeetingOutcome,
  MeetingRecord,
  SignatureRequestDraft,
  SourcedNumber,
} from "@familiar/shared";
import { formatValue } from "./facts.ts";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const chip = (value: string, tool: string) => `<span class="v">${esc(value)}<i>${esc(tool)}</i></span>`;
const num = (n: SourcedNumber | null) => (n ? chip(formatValue(n.value, n.unit), n.tool) : "–");

function statementHtml(template: string, facts: Map<string, Fact>): string {
  return template
    .split(/(\{[A-Z]\d+\})/g)
    .map((part) => {
      const fact = /^\{([A-Z]\d+)\}$/.exec(part)?.[1];
      const f = fact ? facts.get(fact) : undefined;
      return f ? chip(formatValue(f.value, f.unit), f.tool) : esc(part);
    })
    .join("");
}

const AGENT_ROLE = { lumen: "Analysis", nyx: "Risk", kit: "Decision" } as const;

const OUTCOME_LABEL: Record<MeetingOutcome, string> = {
  held: "nothing sent",
  "handed-over": "handed to the executor",
  "handoff-unknown": "hand-off unconfirmed",
  "not-sent": "not sent",
  "signature-requested": "signature requested",
  "signature-failed": "signature request failed",
};

function candidateRow(c: CandidateScore, chosen: boolean): string {
  return `<tr class="${chosen ? "chosen" : ""}">
    <td><b>${esc(c.id)}</b>${chosen ? ' <span class="tag">chosen</span>' : ""}<div class="sub">${num(c.priceLower)} – ${num(c.priceUpper)}</div></td>
    <td>${num(c.inRangeRatio)}</td><td>${num(c.feeMultiple)}</td><td>${num(c.expectedFees)}</td><td>${num(c.expectedLvr)}</td>
    <td>${num(c.moveCost)}</td><td><b>${num(c.score)}</b></td><td>${c.id === "hold" ? "–" : num(c.gainOverHold)}</td>
    <td>${c.id === "hold" ? "–" : num(c.threshold)}</td></tr>`;
}

export interface RenderExtras {
  title: string;
  signature?: SignatureRequestDraft | null;
  txHash?: string | null;
}

export function renderMeetingHtml(record: MeetingRecord, extras: RenderExtras): string {
  const d = record.decision;
  const facts = new Map(record.facts.map((f) => [f.id, f]));
  const outcome =
    d.action === "hold"
      ? `<span class="badge hold">HOLD</span>`
      : d.route === "execute"
        ? `<span class="badge go">MOVE · agent executes</span>`
        : `<span class="badge sign">MOVE · owner signs</span>`;
  const happened = `<span class="sub">${esc(OUTCOME_LABEL[record.outcome])}</span>`;
  const range = (r: { tickLower: number; tickUpper: number } | null) => (r ? `${r.tickLower} … ${r.tickUpper}` : "–");
  const statements = record.statements
    .map(
      (s) => `<div class="say ${s.agent}"><div class="who">${esc(s.agent[0]?.toUpperCase() + s.agent.slice(1))}
      <span>${AGENT_ROLE[s.agent]} · ${esc(s.model)}</span>${s.agent === "nyx" ? `<span class="verdict ${record.nyx.verdict}">${record.nyx.verdict}</span>` : ""}${
        s.agent === "lumen"
          ? `<span class="read">${esc(record.analysis.read)}${record.analysis.reused ? " · shared analysis" : ""}</span>`
          : ""
      }</div>
      <p>${statementHtml(s.template, facts)}</p>${s.fallback ? `<div class="fb">fallback: ${esc(s.fallback)}</div>` : ""}</div>`,
    )
    .join("");
  const gates = record.nyx.gates
    .map(
      (g) =>
        `<li class="${g.passed ? "ok" : g.effect === "none" ? "note" : "bad"}"><b>${g.passed ? "✓" : g.effect === "none" ? "!" : "✕"} ${esc(g.id)}${g.candidate ? ` · ${esc(g.candidate)}` : ""}</b>${
          g.passed
            ? ""
            : g.effect === "none"
              ? ` <span class="tag">note only</span>`
              : ` <span class="tag">forces ${esc(g.effect)}</span>`
        }<div>${esc(g.reason)}</div></li>`,
    )
    .join("");
  const card = extras.signature
    ? `<section class="card"><h2>Signature request</h2><p class="lead">The council wants to move to ${esc(range(extras.signature.to))}, but the agents may not do it alone:</p>
       <ol>${extras.signature.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ol>
       ${extras.signature.revert ? `<div class="sub">Simulated with eth_call → <code>${esc(extras.signature.revert.error)}</code> (${esc(extras.signature.revert.origin)}) · <code>${esc(extras.signature.revert.data.slice(0, 26))}…</code></div>` : ""}</section>`
    : "";
  const n = d.numbers;
  const numbers = [
    ["In-range ratio", n.inRangeRatio],
    ["Fees vs ±10% range", n.feeMultiple],
    ["Move amount (swap)", n.moveAmount],
    ["Tier share limit", n.limit],
    ["Gain over hold", n.scoreGain],
    ["Move threshold", n.threshold],
  ] as const;
  const calls = record.toolCalls
    .map(
      (t) =>
        `<tr class="${t.ok ? "" : "bad"}"><td>${esc(t.id)}</td><td class="${t.agent}">${esc(t.agent)}</td><td><code>${esc(t.tool)}</code></td><td>${t.ok ? "ok" : esc(t.error ?? "failed")}</td><td>${t.facts.map(esc).join(" ")}</td></tr>`,
    )
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(extras.title)}</title><style>${CSS}</style></head><body><main>
<header><div class="eyebrow">Agent council · meeting ${esc(record.id.slice(0, 8))}</div><h1>${esc(extras.title)}</h1>
<div class="meta">${esc(record.chain)} · vault <code>${esc(record.vault.slice(0, 10))}…</code> · woken by <b>${esc(record.wake)}</b> · Tier ${d.tier} (preset ${d.preset}) · width ${d.widthTicks} ticks</div>
<div class="outcome">${outcome}${happened}<span>candidate <b>${esc(d.candidate)}</b> · from ${range(d.from)} → ${range(d.to)}</span>${extras.txHash ? `<span class="sub">tx <code>${esc(extras.txHash.slice(0, 12))}…</code></span>` : ""}</div></header>
${card}
<section><h2>Meeting</h2>${statements}</section>
<section><h2>Candidates <span class="h2sub">score = expected fees − expected LVR − move cost over the scoring horizon (pool hours)</span></h2>
<table class="cands"><thead><tr><th>Range</th><th>In range</th><th>Fees vs ±10%</th><th>Fees</th><th>LVR</th><th>Move cost</th><th>Score</th><th>Gain vs hold</th><th>Threshold</th></tr></thead>
<tbody>${record.candidates.map((c) => candidateRow(c, c.id === d.candidate)).join("")}</tbody></table></section>
<section class="two"><div><h2>Nyx's checks</h2><ul class="gates">${gates}</ul></div>
<div><h2>Decision numbers</h2><dl>${numbers.map(([k, v]) => `<dt>${k}</dt><dd>${num(v)}</dd>`).join("")}</dl></div></section>
<section><h2>Tool calls</h2><table class="calls"><thead><tr><th>Call</th><th>Agent</th><th>Tool</th><th>Result</th><th>Facts</th></tr></thead><tbody>${calls}</tbody></table></section>
</main></body></html>`;
}

export function renderIndexHtml(items: { file: string; title: string; summary: string }[]): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agent council demo</title><style>${CSS}</style></head><body><main>
<header><div class="eyebrow">DES-819</div><h1>Agent council demo</h1><div class="meta">Scripted model, fake chain. Every number is a tool result.</div></header>
<section><ul class="index">${items.map((i) => `<li><a href="${esc(i.file)}">${esc(i.title)}</a><div>${esc(i.summary)}</div></li>`).join("")}</ul></section></main></body></html>`;
}

const CSS = `
:root{--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--bg:#fbfbfd;--lumen:#2f6fde;--nyx:#b4235a;--kit:#1f7a4d;--warn:#b85c00}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{max-width:1080px;margin:0 auto;padding:28px 20px 60px}h1{font-size:24px;margin:2px 0 6px}h2{font-size:15px;margin:0 0 10px}
.h2sub{font-weight:400;color:var(--mute);font-size:12px;margin-left:8px}.eyebrow{color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.meta{color:var(--mute)}.outcome{display:flex;gap:12px;align-items:center;margin-top:12px;flex-wrap:wrap}
.badge{font-weight:700;font-size:12px;padding:4px 10px;border-radius:999px;color:#fff}.badge.go{background:var(--kit)}.badge.sign{background:var(--warn)}.badge.hold{background:#636366}
section{background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-top:16px}section.two{display:grid;grid-template-columns:1.3fr 1fr;gap:20px}
.card{border:2px solid var(--warn);background:#fffaf3}.card ol{margin:6px 0 8px;padding-left:20px;font-size:15px;font-weight:600}.lead{margin:0}
.say{border-left:3px solid var(--line);padding:6px 0 6px 12px;margin:10px 0}.say p{margin:4px 0 0;font-size:14.5px}
.say.lumen{border-color:var(--lumen)}.say.nyx{border-color:var(--nyx)}.say.kit{border-color:var(--kit)}
.who{font-weight:700;display:flex;gap:8px;align-items:center}.who span{font-weight:400;color:var(--mute);font-size:12px}
.verdict{font-weight:700!important;text-transform:uppercase;font-size:11px!important;padding:1px 7px;border-radius:6px}.verdict.oppose{background:#fde7ef;color:var(--nyx)!important}.verdict.pass{background:#e6f4ec;color:var(--kit)!important}
.read{background:#eef3fd;color:var(--lumen)!important;padding:1px 7px;border-radius:6px}
.v{white-space:nowrap;font-weight:600;background:#f2f2f7;border-radius:6px;padding:1px 5px}.v i{font-style:normal;font-weight:500;font-size:10.5px;color:#5856d6;margin-left:5px;font-family:ui-monospace,Menlo,monospace}
table{width:100%;border-collapse:collapse;font-size:13px}th{text-align:left;color:var(--mute);font-weight:500;font-size:12px;border-bottom:1px solid var(--line);padding:6px}
td{padding:7px 6px;border-bottom:1px solid var(--line);vertical-align:top}tr.chosen td{background:#f1f8f4}.sub{color:var(--mute);font-size:12px;margin-top:3px}
.tag{font-size:11px;background:#ececf1;border-radius:5px;padding:1px 6px;color:var(--mute);font-weight:500}
.gates{list-style:none;margin:0;padding:0}.gates li{padding:6px 0;border-bottom:1px solid var(--line)}.gates li.ok b{color:var(--kit)}.gates li.bad b{color:var(--nyx)}.gates li.note b{color:var(--mute)}.gates li div{color:#3a3a3c}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0}dt{color:var(--mute)}dd{margin:0}
.calls td.lumen{color:var(--lumen)}.calls td.nyx{color:var(--nyx)}.calls td.kit{color:var(--kit)}.calls tr.bad td{color:var(--nyx)}
.cands td{padding:8px 5px}.cands .v{display:inline-flex;flex-direction:column;line-height:1.25;padding:2px 5px}.cands .v i{margin:0}
.cands .sub .v{display:inline;padding:0 3px}.cands .sub .v i{display:none}
.fb{color:var(--warn);font-size:12px}code{font-family:ui-monospace,Menlo,monospace;font-size:12px}
.index{list-style:none;padding:0;margin:0}.index li{padding:10px 0;border-bottom:1px solid var(--line)}.index a{font-weight:600;color:var(--lumen)}
`;
