"use client";

import { TIERS, type Tier } from "@familiar/shared";
import { useMemo, useState } from "react";
import {
  aloneLimit,
  currentTier,
  filterRows,
  type LedgerFilter,
  ledgerCounts,
  ledgerRows,
  type TierEvent,
  tierEvents,
  tierEventText,
  vaultValue,
} from "../lib/council-log.ts";
import { csvText, downloadCsv } from "../lib/csv.ts";
import { depositValue } from "../lib/deposit.ts";
import { type AgentCard, agentCards, beatHolding, pct, resultCell, toneOf } from "../lib/scorecard.ts";
import { useLocalTierChanges } from "../lib/tier-port.ts";
import { useScorer } from "../lib/use-scorer.ts";
import { useVaultLog } from "../lib/use-vault-log.ts";
import { useVaultRef, type VaultRef } from "../lib/vault-ref.ts";
import { Avatar } from "./characters.tsx";
import { HcsLink, rangeText, timeText } from "./council-cards.tsx";
import { Icon, Pips } from "./icons.tsx";
import { Side } from "./side.tsx";
import { ChainLogo } from "./tokens.tsx";
import { VaultGate, VaultTop } from "./vault-top.tsx";

/** Screen ⑤: the vault's tier over time, the ladder, and every logged decision and tier change. */
export function LedgerScreen({ id }: { id: string }) {
  const state = useVaultRef(id);
  if (state.status !== "ready") return <VaultGate id={id} state={state} />;
  return <Ledger key={state.ref.id} vref={state.ref} />;
}

const TILE_TONE = { mint: "up", coral: "down", dim: "" } as const;

const FILTERS: [LedgerFilter, string][] = [
  ["all", "All"],
  ["alone", "Alone"],
  ["signed", "Signature"],
  ["tier", "Tier change"],
];

function Ledger({ vref }: { vref: VaultRef }) {
  const logState = useVaultLog(vref.chain, vref.vault);
  const local = useLocalTierChanges(vref.chain, vref.vault);
  const [filter, setFilter] = useState<LedgerFilter>("all");
  const log = logState.state === "ready" ? logState.log : null;
  const decisions = useMemo(
    () =>
      [...(log?.decisions ?? [])].sort(
        (a, b) => Date.parse(a.entry.record.startedAt) - Date.parse(b.entry.record.startedAt),
      ),
    [log],
  );
  const latest = decisions.at(-1)?.entry.record ?? null;
  const cap: Tier = vref.cap ?? latest?.decision.preset ?? 3;
  const value =
    (latest ? vaultValue(latest) : null) ??
    (vref.stored ? depositValue(vref.stored.amounts, vref.stored.price ?? vref.pool.price) : null);
  const tier = currentTier(log, local, vref.startTier);
  const events = tierEvents(log, local);
  const all = ledgerRows(vref.chain, log, local, rangeText);
  const rows = filterRows(all, filter);
  const counts = ledgerCounts(all);
  const topicUrl = logState.state === "ready" ? logState.topicUrl : null;
  const topicId = logState.state === "ready" ? logState.topicId : null;
  const scorer = useScorer(vref.chain, vref.vault);
  const scores = scorer.state === "ready" ? scorer.view : null;
  const scoreOf = new Map((scores?.decisions ?? []).map((d) => [d.meetingId, d]));
  const beat = beatHolding(scores);
  const cards = agentCards(scores);

  /** The log rows under the chosen filter, as the table shows them, to a CSV file. */
  function exportLog() {
    const lines = rows.map((r) => {
      const score = r.meetingId ? scoreOf.get(r.meetingId) : undefined;
      const cell = resultCell(score, timeText);
      const entry = score?.agents.find((a) => a.agent === "kit")?.feedback ?? null;
      return [
        r.at,
        r.pill[0],
        r.what,
        r.who,
        cell ? cell[0] : (r.result ?? r.unscored ?? ""),
        r.chain,
        r.hcs ? r.hcs.label : "Simulated · this browser",
        r.hcs ? r.hcs.url : "",
        entry ? entry.link : "",
      ];
    });
    const header = ["Time (UTC)", "Type", "What", "Who", "vs. holding", "Chain", "HCS", "HCS link", "ERC-8004"];
    downloadCsv(
      `familiar-${vref.chain}-${vref.vault.slice(0, 8)}-log${filter === "all" ? "" : `-${filter}`}.csv`,
      csvText([header, ...lines]),
    );
  }

  return (
    <div className="app no-right">
      <Side active={vref.id} />
      <main className="main">
        <VaultTop vref={vref} tab="ledger" />
        <div className="ledger">
          <div className="tiles">
            <div className="card tile">
              <div className="l">Council decisions</div>
              <div className="n num">
                {counts.meetings}
                {counts.held > 0 && <span className="sm"> · {counts.held} held</span>}
              </div>
            </div>
            <div className="card tile">
              <div className="l">Moves alone · via signature</div>
              <div className="n num">
                {counts.alone}
                <span className="sm"> · {counts.signed}</span>
              </div>
            </div>
            <div className="card tile" data-tile="beat-holding">
              <div className="l">Beat holding</div>
              {beat.scored > 0 ? (
                <>
                  <div className="n num">
                    {beat.beat}
                    <span className="sm"> / {beat.scored}</span>
                  </div>
                  <div className={`s num ${TILE_TONE[toneOf(beat.total ?? 0)]}`}>
                    {pct(beat.total ?? 0)} vs. holding, added up
                  </div>
                </>
              ) : (
                <>
                  <div className="n num dimn">—</div>
                  <div className="s">{scorer.state === "off" ? "Scorer off" : "Scored calls appear here"}</div>
                </>
              )}
            </div>
            <div className="card tile">
              <div className="l">Tier now</div>
              <div className="n num tilet">
                {tier} <Pips n={tier} cap={cap} />
              </div>
            </div>
          </div>
          <div className="grid2">
            <div className="card sec">
              <h3>
                Tier changes
                <span className="legend">
                  <span>
                    <svg width="12" height="12" aria-hidden="true">
                      <circle cx="6" cy="6" r="5" fill="var(--ember)" />
                    </svg>
                    By results
                  </span>
                  <span>
                    <svg width="12" height="12" aria-hidden="true">
                      <rect x="1" y="1" width="10" height="10" rx="2.5" fill="var(--lilac)" />
                    </svg>
                    Set by you
                  </span>
                </span>
              </h3>
              <TierChart events={events} start={events[0]?.from ?? tier} cap={cap} />
            </div>
            <div className="card sec">
              <h3>Tiers</h3>
              <table className="t">
                <thead>
                  <tr>
                    <th>Tier</th>
                    <th>Alone, per move</th>
                    <th>Shift</th>
                    <th>Wait</th>
                  </tr>
                </thead>
                <tbody>
                  {TIERS.map((t) => (
                    <tr key={t.id} className={t.id === tier ? "cur" : ""}>
                      <td>
                        <span className="tcell">
                          <Pips n={t.id} cap={3} />
                          <b className="num">{t.id}</b>
                        </span>
                      </td>
                      <td className="num">{aloneLimit(t.id, value).replace("up to ", "")}</td>
                      <td className="num">{t.maxShift ? `${t.maxShift}×` : "—"}</td>
                      <td className="num">{t.cooldownMin ? `${t.cooldownMin} min` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="pillrow">
                <span className="pill mint">↑ 4 of last 5 beat holding</span>
                <span className="pill coral">↓ &gt;1% worse than holding</span>
                <span className="pill lilac">You can set it anytime</span>
              </div>
            </div>
          </div>
          <ByAgent cards={cards} note={scorer.state === "off" ? `The scorer is off: ${scorer.reason}` : null} />
          <div className="card sec">
            <div className="filters">
              <h3>Log</h3>
              <div className="seg" style={{ marginLeft: "auto" }}>
                {FILTERS.map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={filter === k ? "on" : ""}
                    aria-pressed={filter === k}
                    onClick={() => setFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button type="button" className="btn sm" onClick={exportLog} disabled={rows.length === 0}>
                <Icon.down />
                Export CSV
              </button>
              {topicUrl && topicId ? (
                <a className="chip" href={topicUrl} target="_blank" rel="noreferrer">
                  <span className="hmark">H</span>
                  HCS topic {topicId}
                  <Icon.ext />
                </a>
              ) : null}
            </div>
            {logState.state === "loading" && <div className="lognote">Reading the decision log from Hedera…</div>}
            {logState.state === "off" && <div className="lognote">Decision log is off: {logState.reason}</div>}
            {logState.state === "ready" && logState.skipped > 0 && (
              <div className="lognote">
                {logState.skipped} entr{logState.skipped === 1 ? "y" : "ies"} on the topic in another format left out.
              </div>
            )}
            <table className="t log">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Type</th>
                  <th>What</th>
                  <th>Who</th>
                  <th className="r">vs. holding</th>
                  <th>Chain</th>
                  <th>Proof</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const score = r.meetingId ? scoreOf.get(r.meetingId) : undefined;
                  const cell = resultCell(score, timeText);
                  const entry = score?.agents.find((a) => a.agent === "kit")?.feedback ?? null;
                  return (
                    <tr key={r.key}>
                      <td className="num dim">{timeText(r.at)}</td>
                      <td>
                        <span className={`pill ${r.pill[1]}`}>{r.pill[0]}</span>
                      </td>
                      <td>{r.what}</td>
                      <td className="dim">{r.who}</td>
                      <td className={`r num sm ${cell ? cell[1] : "dim"}`}>
                        {cell ? cell[0] : (r.result ?? r.unscored ?? "—")}
                      </td>
                      <td>
                        <ChainLogo chain={r.chain} size={18} />
                      </td>
                      <td>
                        <span className="proof">
                          {r.hcs ? (
                            <HcsLink label={r.hcs.label} url={r.hcs.url} />
                          ) : (
                            <span className="pill amber">Simulated · this browser</span>
                          )}
                          {entry && (
                            <a className="link" href={entry.link} target="_blank" rel="noreferrer">
                              ERC-8004
                              <Icon.ext />
                            </a>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && logState.state === "ready" && (
                  <tr>
                    <td colSpan={7} className="dim">
                      Nothing logged{filter === "all" ? " yet" : " of this kind"}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <p className="foot">
              Every council decision and tier change is a message on the HCS topic, so anyone can read the same record
              back. Scored calls also go to the agent’s ERC-8004 reputation.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

/** The three agents scored side by side: only Kit's vault result moves the tier; every result goes to ERC-8004. */
function ByAgent({ cards, note }: { cards: AgentCard[]; note: string | null }) {
  return (
    <section className="byagent" data-section="by-agent">
      <div className="byhead">
        <b>BY AGENT</b>
        <span>
          Scored at the same time. Only the vault result moves the tier. Each result goes to ERC-8004, tagged by agent.
        </span>
      </div>
      {note && <div className="lognote">{note}</div>}
      <div className="agents3">
        {cards.map((c) => (
          <div key={c.agent} className="card acard" data-agent={c.agent}>
            <div className="ahd">
              <Avatar agent={c.agent} size={34} />
              <span>
                <b>{c.agent === "lumen" ? "Lumen" : c.agent === "nyx" ? "Nyx" : "Kit"}</b>
                <span className="role">{c.role}</span>
              </span>
              <span className={`big num ${c.tone}`}>{c.headline ?? "—"}</span>
            </div>
            <p>{c.line}</p>
            {c.entry ? (
              <a className="link" href={c.entry.link} target="_blank" rel="noreferrer">
                ERC-8004{c.entry.agentId ? ` #${c.entry.agentId}` : ""} · {c.agent}
                <Icon.ext />
              </a>
            ) : (
              <span className="link pending">ERC-8004 · no entry yet</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Tier as a step line through each change, evenly spaced: circles by results, squares set by the owner. */
function TierChart({ events, start, cap }: { events: TierEvent[]; start: Tier; cap: Tier }) {
  const W = 640;
  const H = 230;
  const P = { l: 34, r: 16, t: 14, b: 30 };
  // One slot past the last change so its label and the "now" stretch fit inside the chart.
  const n = events.length + 1;
  const x = (i: number) => P.l + (i / n) * (W - P.l - P.r);
  const y = (s: number) => P.t + (3 - s) * ((H - P.t - P.b) / 3);
  let path = `M${x(0)},${y(start)}`;
  events.forEach((e, i) => {
    path += ` H${x(i + 1)} V${y(e.to)}`;
  });
  path += ` H${W - P.r}`;
  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Tier over time" className="chart">
      {[0, 1, 2, 3].map((s) => (
        <g key={s}>
          <line
            x1={P.l}
            x2={W - P.r}
            y1={y(s)}
            y2={y(s)}
            stroke="var(--line)"
            strokeDasharray={s ? "2 4" : undefined}
          />
          <text x={P.l - 10} y={y(s) + 4} fill="var(--dim)" fontSize="11" textAnchor="end">
            {s}
          </text>
        </g>
      ))}
      <line
        x1={P.l}
        x2={W - P.r}
        y1={y(cap)}
        y2={y(cap)}
        stroke="var(--amber)"
        strokeOpacity=".5"
        strokeDasharray="6 4"
      />
      <text x={W - P.r} y={y(cap) - 6} fill="var(--amber)" fontSize="11" textAnchor="end">
        Your cap
      </text>
      <path d={path} fill="none" stroke="var(--ember)" strokeWidth="2" strokeLinejoin="round" />
      {events.map((e, i) => {
        const cx = x(i + 1);
        const cy = y(e.to);
        return (
          <g key={e.hcs?.url ?? `local:${e.at}:${e.from}:${e.to}`}>
            <title>{`${timeText(e.at)} · ${tierEventText(e)}`}</title>
            {e.by === "owner" ? (
              <rect
                x={cx - 6}
                y={cy - 6}
                width="12"
                height="12"
                rx="3"
                fill="var(--lilac)"
                stroke="var(--panel)"
                strokeWidth="2"
              />
            ) : (
              <circle cx={cx} cy={cy} r="6" fill="var(--ember)" stroke="var(--panel)" strokeWidth="2" />
            )}
            <text x={cx} y={H - 8} fill="var(--dim)" fontSize="11" textAnchor="middle">
              {timeText(e.at)}
            </text>
          </g>
        );
      })}
      {events.length === 0 && (
        <text x={W / 2} y={H / 2} fill="var(--dim)" fontSize="12" textAnchor="middle">
          No tier changes yet
        </text>
      )}
    </svg>
  );
}
