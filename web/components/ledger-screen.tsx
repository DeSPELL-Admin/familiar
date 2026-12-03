"use client";

import { TIERS, type Tier } from "@familiar/shared";
import { useState } from "react";
import {
  aloneLimit,
  currentTier,
  filterRows,
  type LedgerFilter,
  ledgerRows,
  type TierEvent,
  tierEvents,
  tierEventText,
  vaultValue,
} from "../lib/council-log.ts";
import { depositValue } from "../lib/deposit.ts";
import { useLocalTierChanges } from "../lib/tier-port.ts";
import { useVaultLog } from "../lib/use-vault-log.ts";
import { useVaultRef, type VaultRef } from "../lib/vault-ref.ts";
import { Erc8004Link, HcsLink, rangeText, timeText } from "./council-cards.tsx";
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

const FILTERS: [LedgerFilter, string][] = [
  ["all", "All"],
  ["alone", "Alone"],
  ["signed", "Signed"],
  ["tier", "Tier change"],
];

const KIND: Record<"alone" | "signed" | "tier", [string, string]> = {
  alone: ["Alone", "mint"],
  signed: ["Signed", "amber"],
  tier: ["Tier change", "lilac"],
};

function Ledger({ vref }: { vref: VaultRef }) {
  const logState = useVaultLog(vref.chain, vref.vault);
  const local = useLocalTierChanges(vref.chain, vref.vault);
  const [filter, setFilter] = useState<LedgerFilter>("all");
  const log = logState.state === "ready" ? logState.log : null;
  const decisions = log?.decisions ?? [];
  const latest = decisions.at(-1)?.entry.record ?? null;
  const cap: Tier = vref.cap ?? latest?.decision.preset ?? 3;
  const value =
    (latest ? vaultValue(latest) : null) ?? (vref.stored ? depositValue(vref.stored.amounts, vref.pool.price) : null);
  const tier = currentTier(log, local, vref.startTier);
  const events = tierEvents(log, local);
  const all = ledgerRows(vref.chain, log, local, rangeText);
  const rows = filterRows(all, filter);
  const alone = all.filter((r) => r.kind === "alone").length;
  const signed = all.filter((r) => r.kind === "signed").length;
  const topicUrl = logState.state === "ready" ? logState.topicUrl : null;
  const topicId = logState.state === "ready" ? logState.topicId : null;

  return (
    <div className="app no-right">
      <Side active={vref.id} />
      <main className="main">
        <VaultTop vref={vref} tab="ledger" />
        <div className="ledger">
          <div className="tiles">
            <div className="card tile">
              <div className="l">Council decisions</div>
              <div className="n num">{decisions.length}</div>
            </div>
            <div className="card tile">
              <div className="l">Alone · signed</div>
              <div className="n num">
                {alone}
                <span className="sm"> · {signed}</span>
              </div>
            </div>
            <div className="card tile">
              <div className="l">Beat holding</div>
              <div className="n num dimn">—</div>
              <div className="s">Scored calls appear here</div>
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
              {topicUrl && topicId ? (
                <a className="chip" href={topicUrl} target="_blank" rel="noreferrer">
                  <span className="hmark">H</span>
                  HCS topic {topicId}
                  <Icon.ext />
                </a>
              ) : null}
              <span className="chip">
                <Erc8004Link label="ERC-8004 reputation" url={null} />
              </span>
            </div>
            {logState.state === "loading" && <div className="lognote">Reading the decision log from Hedera…</div>}
            {logState.state === "off" && <div className="lognote">Decision log is off: {logState.reason}</div>}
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
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td className="num dim">{timeText(r.at)}</td>
                    <td>
                      <span className={`pill ${KIND[r.kind][1]}`}>{KIND[r.kind][0]}</span>
                    </td>
                    <td>{r.what}</td>
                    <td className="dim">
                      {r.kind === "signed"
                        ? "Your signature"
                        : r.by === "agents"
                          ? "Agents alone"
                          : r.by === "scorer"
                            ? "Scorer"
                            : "You"}
                    </td>
                    <td className="r num dim sm">{r.result ?? r.unscored ?? "—"}</td>
                    <td>
                      <ChainLogo chain={r.chain} size={18} />
                    </td>
                    <td>
                      {r.hcs ? (
                        <HcsLink label={r.hcs.label} url={r.hcs.url} />
                      ) : (
                        <span className="pill amber">Simulated · this browser</span>
                      )}
                    </td>
                  </tr>
                ))}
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
          <g key={`${e.at}:${e.from}:${e.to}:${e.by}`}>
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
