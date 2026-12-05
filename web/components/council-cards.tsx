"use client";

import {
  type AgentName,
  type AgentStatement,
  type ChainKey,
  type HcsEntry,
  type MeetingRecord,
  type ReferenceGuard,
  type ReferencePriceSource,
  TIERS,
  type Tier,
  type ToolName,
  tierPolicy,
  type WakeReason,
} from "@familiar/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { tierAfterCap } from "../lib/ceiling-call.ts";
import {
  aloneLimit,
  CANDIDATE_LABELS,
  decisionRanges,
  feeText,
  hashscanTxUrl,
  hcsLabel,
  holdGuard,
  holdOutside,
  type Logged,
  meetingGuard,
  meetingOutside,
  notSentReason,
  type OutsideRow,
  REVERTED_AFTER,
  revertLabel,
  revertLine,
  revertWhy,
  type TierEvent,
  tierMove,
  wakeChip,
} from "../lib/council-log.ts";
import { fmt, pct, usd } from "../lib/format.ts";
import { explorerTxUrl } from "../lib/raise-signer.ts";
import { Avatar } from "./characters.tsx";
import { AgentMessage, Typing } from "./chat.tsx";
import { Icon, Pips } from "./icons.tsx";
import { MoveChart } from "./move-chart.tsx";
import { SignFrame } from "./sign-card.tsx";
import "./council.css";
import "./outside.css";

/** Price text that reads at any price level: 2,940 for ETH, 0.2814 for HBAR. */
export function priceText(n: number): string {
  const abs = Math.abs(n);
  return fmt(n, abs >= 100 ? 0 : abs >= 1 ? 2 : 4);
}

export function rangeText([lo, hi]: [number, number]): string {
  return `${priceText(lo)} – ${priceText(hi)}`;
}

/** "12-05 12:00" in the viewer's time zone. */
export function timeText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function HcsLink({ label, url }: { label: string; url: string }) {
  return (
    <a className="link" href={url} target="_blank" rel="noreferrer">
      <span className="hmark">H</span>
      {label}
      <Icon.ext />
    </a>
  );
}

/**
 * ERC-8004 reputation entry of the agent. The reputation registry is deployed by DES-831; until its address is known
 * the link shows as pending instead of pointing somewhere wrong.
 */
export function Erc8004Link({ label, url }: { label: string; url: string | null }) {
  if (!url) {
    return (
      <span className="link pending" title="The scorer has not written an ERC-8004 entry for this agent yet">
        {label} · no entry yet
      </span>
    );
  }
  return (
    <a className="link" href={url} target="_blank" rel="noreferrer">
      {label}
      <Icon.ext />
    </a>
  );
}

const AGENT_FOR: Record<AgentName, "lumen" | "nyx" | "kit"> = { lumen: "lumen", nyx: "nyx", kit: "kit" };

function ToolChips({ statement }: { statement: AgentStatement }) {
  const tools = [...new Set(statement.citations.map((c) => c.tool))] as ToolName[];
  if (tools.length === 0) return null;
  return (
    <span className="tools">
      {tools.map((t) => (
        <code key={t} className="tool">
          {t}
        </code>
      ))}
    </span>
  );
}

function Statement({
  statement,
  card,
  replyTo,
}: {
  statement: AgentStatement;
  card?: ReactNode;
  /** The agent this line answers in the meeting's conversation (Nyx answers Lumen's proposal). */
  replyTo?: AgentName;
}) {
  return (
    <AgentMessage agent={AGENT_FOR[statement.agent]} card={card} replyTo={replyTo && AGENT_FOR[replyTo]}>
      {statement.text}
      <ToolChips statement={statement} />
    </AgentMessage>
  );
}

/** Lumen's candidates as `move_economics` scored them: score = expected fees − expected LVR − move cost. */
export function ScoreCard({ record }: { record: MeetingRecord }) {
  const chosen = record.decision.action === "move" ? record.decision.candidate : "hold";
  const hold = record.candidates.find((c) => c.id === "hold");
  const best = record.candidates.find((c) => c.id === record.decision.candidate);
  return (
    <div className="card scard" data-card="scores">
      <div className="hd">
        <code className="tool">move_economics</code>
        <b>Candidates · same width, different centers</b>
        <span className={`pill ${chosen === "hold" ? "grey" : "mint"}`} style={{ marginLeft: "auto" }}>
          {chosen === "hold" ? "Hold" : "Move"}
        </span>
      </div>
      <table className="t">
        <thead>
          <tr>
            <th />
            <th className="r">Range</th>
            <th className="r">Fees</th>
            <th className="r">LVR</th>
            <th className="r">Cost</th>
            <th className="r">Score</th>
          </tr>
        </thead>
        <tbody>
          {record.candidates.map((c) => (
            <tr key={c.id} className={c.id === chosen ? "pick" : ""}>
              <td>{CANDIDATE_LABELS[c.id]}</td>
              <td className="r num">{rangeText([c.priceLower.value, c.priceUpper.value])}</td>
              <td className="r num">{usd(c.expectedFees.value)}</td>
              <td className="r num">−{usd(c.expectedLvr.value)}</td>
              <td className="r num">{c.moveCost.value ? `−${usd(c.moveCost.value)}` : "—"}</td>
              <td className="r num">
                <b>{usd(c.score.value)}</b>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {best && hold && best.id !== "hold" && (
        <div className="foot num">
          <span>
            {CANDIDATE_LABELS[best.id]} − hold <b>{usd(best.gainOverHold.value)}</b>
          </span>
          <span>
            Bar <b>{usd(best.threshold.value)}</b> = max(cost × 2, 0.1% of value)
          </span>
        </div>
      )}
    </div>
  );
}

/** Nyx's checks: every gate the meeting ran, failed ones first. */
function ChecksCard({ record }: { record: MeetingRecord }) {
  const gates = [...record.nyx.gates].sort((a, b) => Number(a.passed) - Number(b.passed));
  return (
    <div className="card checks" data-card="checks">
      {gates.map((g) => (
        <div key={`${g.id}:${g.candidate}:${g.reason}`} className={`chk${g.passed ? "" : " bad"}`}>
          <span className="ic">{g.passed ? <Icon.check /> : "!"}</span>
          <span>{g.reason}</span>
        </div>
      ))}
    </div>
  );
}

const SOURCE_LABELS: Record<ReferencePriceSource, string> = {
  chainlink: "Chainlink",
  "mainnet-replay": "mainnet replay",
};

/** Nyx's line over a failed price check: the council holds, and a move can still go to the owner as a signature. */
const GUARD_LINE =
  "The pool and the reference disagree by more than the limit, so this may not be the market. Nothing moves alone until the two agree again.";

/**
 * The reference price check when it stopped the council (`reference-deviation`): the pool's price, the reference, the
 * gap against the limit, and what that means. Only drawn for a failed check; a passed one is a line in Nyx's checks.
 */
export function GuardCard({ guard, hcs }: { guard: ReferenceGuard; hcs: { label: string; url: string } }) {
  return (
    <div className="card ocard excard fail" data-card="guard">
      <div className="hd">
        <span className="pill coral">
          {Icon.x()}
          Blocked · price check
        </span>
        <code className="tool">reference_price</code>
      </div>
      <div>
        <div className="kv">
          <span className="k">Pool price</span>
          <span className="v num">{priceText(guard.pool)}</span>
        </div>
        <div className="kv">
          <span className="k">Reference · {SOURCE_LABELS[guard.source]}</span>
          <span className="v num">{priceText(guard.reference)}</span>
        </div>
        <div className="kv">
          <span className="k">Gap</span>
          <span className="v num">
            <span className="bad">{pct(guard.deviation, 1)}</span>
            <span className="dim"> · limit {pct(guard.limit, guard.limit * 100 < 1 ? 1 : 0)}</span>
          </span>
        </div>
        <div className="kv">
          <span className="k">What happens</span>
          <span className="v">No move alone until they agree again</span>
        </div>
      </div>
      <div className="links">
        <HcsLink label={hcs.label} url={hcs.url} />
      </div>
    </div>
  );
}

/** What the meeting did: the move it sent, the signature it asked for, or the hold. */
export function OutcomeCard({ logged }: { logged: Logged<Extract<Logged["entry"], { kind: "decision" }>> }) {
  const record = logged.entry.record;
  const d = record.decision;
  const { from, to } = decisionRanges(record);
  const pill =
    record.outcome === "handed-over"
      ? { cls: "mint", text: "Done alone", icon: true }
      : record.outcome === "signature-requested"
        ? { cls: "amber", text: "Needs your signature", icon: false }
        : record.outcome === "held"
          ? { cls: "grey", text: "Held", icon: false }
          : { cls: "coral", text: "Not sent", icon: false };
  const title = d.action === "hold" ? "Range held" : record.outcome === "handed-over" ? "Range moved" : "Move range";
  const notSent = notSentReason(record);
  return (
    <div className="card ocard" data-card="outcome">
      <div className="hd">
        <b>{title}</b>
        <span className={`pill ${pill.cls}`}>
          {pill.icon && <Icon.check />}
          {pill.text}
        </span>
        <span className="num when">{timeText(d.decidedAt)}</span>
      </div>
      {to && <MoveChart record={record} />}
      <div>
        {from && (
          <div className="kv">
            <span className="k">From</span>
            <span className="v num">{rangeText(from)}</span>
          </div>
        )}
        {to && (
          <div className="kv">
            <span className="k">To</span>
            <span className="v num">
              {rangeText(to)} · {CANDIDATE_LABELS[d.candidate]}
            </span>
          </div>
        )}
        {d.numbers.moveAmount && (
          <div className="kv">
            <span className="k">Swap to rebalance</span>
            <span className="v num">
              {usd(d.numbers.moveAmount.value, 0)}
              {d.numbers.limit && (
                <span className="dim">
                  / Tier {d.tier} limit {pct(d.numbers.limit.value)} of vault
                </span>
              )}
            </span>
          </div>
        )}
        {d.blocks.map((b) => (
          <div key={`${b.id}:${b.candidate}:${b.reason}`} className="kv why">
            <span className="k">Why it needs you</span>
            <span className="v">{b.reason}</span>
          </div>
        ))}
        {notSent && (
          <div className="kv why">
            <span className="k">Why it was not sent</span>
            <span className="v">{notSent}</span>
          </div>
        )}
      </div>
      <div className="links">
        <HcsLink label={`${hcsLabel(logged.sequenceNumbers)} · decision`} url={hashscanTxUrl(logged.transactionId)} />
      </div>
    </div>
  );
}

/** A move the chain reverted, with the ranges it read from the move's ticks (`tried`, and `kept`: the range it left). */
export interface FailedMove {
  logged: Logged<Extract<HcsEntry, { kind: "reverted" }>>;
  tried: [number, number];
  kept: [number, number];
}

/**
 * A move the council sent that the chain reverted (DES-615, the design's exception card): who stopped it, the range it
 * tried, why, that the funds and the range did not change, the fee it spent, and the reverted transaction.
 */
export function FailCard({ failed }: { failed: FailedMove }) {
  const { logged, tried, kept } = failed;
  const move = logged.entry.move;
  const explorer = move.chain === "hedera-testnet" ? "HashScan" : "Uniscan";
  return (
    <div className="card ocard excard fail" data-card="failed">
      <div className="hd">
        <span className="pill coral">
          {Icon.x()}
          {revertLabel(move)}
        </span>
        <b>Move range</b>
        <span className="num when">{timeText(move.at)}</span>
      </div>
      <div>
        <div className="kv">
          <span className="k">Tried</span>
          <span className="v num">{rangeText(tried)}</span>
        </div>
        <div className="kv">
          <span className="k">Why it failed</span>
          <span className="v long">{revertWhy(move) ?? "The chain did not give a reason"}</span>
        </div>
        <div className="kv">
          <span className="k">Your funds</span>
          <span className="v num good">
            <Icon.check />
            Unchanged · still {rangeText(kept)}
          </span>
        </div>
        <div className="kv">
          <span className="k">Network fee spent</span>
          <span className="v num">{feeText(move.chain, move.fee)}</span>
        </div>
      </div>
      <div className="links">
        <a className="link" href={explorerTxUrl(move.chain, move.txHash)} target="_blank" rel="noreferrer">
          {explorer} tx (reverted)
          <Icon.ext />
        </a>
        <HcsLink label={`${hcsLabel(logged.sequenceNumbers)} · reverted`} url={hashscanTxUrl(logged.transactionId)} />
      </div>
    </div>
  );
}

/** Why a meeting woke, colored by kind: price amber, goal coral, outside sky, chat lilac. */
function WakeChip({ wake, wakeOn }: { wake: WakeReason; wakeOn?: unknown }) {
  const chip = wakeChip(wake, wakeOn);
  return (
    <span className={`pill wake k-${chip.kind}`} data-wake={chip.kind} title={chip.text}>
      <Icon.eye />
      <span className="wt">{chip.text}</span>
    </span>
  );
}

/**
 * What Lumen read outside the pool (`outside_signals`): one line per signal with its source, and what such signals
 * may do. A line past its alert line is in coral.
 */
export function OutsideCard({ rows }: { rows: readonly OutsideRow[] }) {
  return (
    <div className="outside" data-card="outside">
      <div className="ttl">
        <Icon.eye />
        What Lumen saw outside the pool
      </div>
      {rows.map((r) => (
        <div key={r.key} className="sig" data-signal={r.key} data-alert={r.alert ? "on" : undefined}>
          <span>{r.name}</span>
          <span className={`v num${r.alert ? " alert" : ""}`}>{r.value}</span>
          <span className="src">{r.source}</span>
        </div>
      ))}
      <div className="onote">
        <Icon.shield />
        <span>Outside signals can wake us and make us more careful. They never raise what we may move.</span>
      </div>
    </div>
  );
}

/** In the outside box's place on a chain that reads no outside signals: the Unichain pool replays past trades. */
function OutsideOff() {
  return (
    <div className="outside-off" data-card="outside-off">
      <Icon.replay />
      <span>
        <b>Replaying past trades — outside signals off.</b> This pool replays a day of mainnet trades, so live market
        data wouldn’t match it.
      </span>
    </div>
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a replayed line types before it shows (longer lines a little longer), and the pause after it. */
const replayTypingMs = (text: string) => Math.min(1500, 520 + text.length * 4);
const REPLAY_GAP_MS = 260;

/**
 * One council meeting from the HCS log. Folded, it shows Kit's call and what happened; unfolded, the whole meeting:
 * Lumen's read, the candidate scores, Nyx's checks and Kit's reasons. `sign` is the live signature card of a meeting
 * that asked for the owner's signature (DES-829); it takes the logged outcome's place. `failed` is the meeting's move
 * the chain reverted: its card takes the place of both, and Nyx or Kit say why and that nothing changed. Replay plays
 * the meeting again, one agent at a time with the typing dots, and leaves it unfolded.
 */
export function MeetingBlock({
  logged,
  index,
  open,
  onToggle,
  sign,
  failed,
}: {
  logged: Logged<Extract<Logged["entry"], { kind: "decision" }>>;
  index: number;
  open: boolean;
  onToggle(): void;
  sign?: ReactNode;
  failed?: FailedMove | null;
}) {
  const record = logged.entry.record;
  const by = (agent: AgentName) => record.statements.find((s) => s.agent === agent);
  const lumen = by("lumen") ?? record.analysis.statement;
  const nyx = by("nyx");
  const kit = by("kit");
  const split = record.nyx.verdict === "oppose";
  const outcome = failed ? <FailCard failed={failed} /> : (sign ?? <OutcomeCard logged={logged} />);
  const guard = meetingGuard(record);
  const blocked = guard !== null && !guard.passed;
  const hcs = { label: `${hcsLabel(logged.sequenceNumbers)} · decision`, url: hashscanTxUrl(logged.transactionId) };
  const why = failed ? revertLine(failed.logged.entry.move) : null;
  const outside = meetingOutside(record);
  // `folded`: still shown when the meeting is folded (Kit's call and what came of it).
  const steps: { key: string; agent: AgentName; text: string; node: ReactNode; folded?: boolean }[] = [
    {
      key: "lumen",
      agent: "lumen",
      text: lumen.text,
      node: (
        <Statement
          statement={lumen}
          card={
            <>
              {outside?.kind === "off" ? <OutsideOff /> : outside && <OutsideCard rows={outside.rows} />}
              <ScoreCard record={record} />
            </>
          }
        />
      ),
    },
    ...(nyx
      ? [
          {
            key: "nyx",
            agent: "nyx" as const,
            text: nyx.text,
            node: <Statement statement={nyx} card={<ChecksCard record={record} />} replyTo="lumen" />,
          },
        ]
      : []),
    ...(blocked
      ? [
          {
            key: "guard",
            agent: "nyx" as const,
            text: GUARD_LINE,
            node: (
              <AgentMessage agent="nyx" mood="alert" card={<GuardCard guard={guard} hcs={hcs} />}>
                {GUARD_LINE}
              </AgentMessage>
            ),
          },
        ]
      : []),
    kit
      ? { key: "kit", agent: "kit", text: kit.text, node: <Statement statement={kit} card={outcome} />, folded: true }
      : {
          key: "kit",
          agent: "kit",
          text: record.decision.reasons.kit,
          // An entry without Kit's line still shows what happened, with the reason from the decision.
          node: (
            <AgentMessage agent="kit" card={outcome}>
              {record.decision.reasons.kit || "What the council did:"}
            </AgentMessage>
          ),
          folded: true,
        },
    ...(why
      ? [
          {
            key: "why-failed",
            agent: why.agent,
            text: why.text,
            node: (
              <AgentMessage agent={why.agent} mood={why.agent === "nyx" ? "alert" : "think"}>
                {why.text}
              </AgentMessage>
            ),
          },
          {
            key: "after-failed",
            agent: "kit" as const,
            text: REVERTED_AFTER,
            node: <AgentMessage agent="kit">{REVERTED_AFTER}</AgentMessage>,
            folded: true,
          },
        ]
      : []),
  ];
  // While replaying: how many lines are back and who is typing the next one. A newer replay (or leaving) stops the old.
  const [replay, setReplay] = useState<{ shown: number; typing: AgentName | null } | null>(null);
  const run = useRef(0);
  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );
  async function replayMeeting() {
    const me = ++run.current;
    const wasOpen = open;
    for (const [i, step] of steps.entries()) {
      setReplay({ shown: i, typing: step.agent });
      await sleep(replayTypingMs(step.text));
      if (run.current !== me) return;
      setReplay({ shown: i + 1, typing: null });
      await sleep(REPLAY_GAP_MS);
      if (run.current !== me) return;
    }
    setReplay(null);
    if (!wasOpen) onToggle();
  }
  return (
    <div className="meeting" data-meeting={record.id}>
      <div className="council in">
        <span className="stack">
          <Avatar agent="lumen" size={22} />
          <Avatar agent="nyx" size={22} />
          <Avatar agent="kit" size={22} />
        </span>
        <b>
          Council #{index} · {timeText(record.startedAt)}
        </b>
        <WakeChip wake={record.wake} wakeOn={record.wakeOn} />
        {failed ? (
          <span className="pill coral">Failed</span>
        ) : blocked ? (
          <span className="pill coral">Blocked</span>
        ) : (
          split && <span className="pill coral">Nyx objects</span>
        )}
        <button
          type="button"
          className="replay"
          disabled={replay !== null}
          aria-label={`Replay council #${index}`}
          onClick={() => void replayMeeting()}
        >
          <Icon.replay />
          Replay
        </button>
        <button type="button" className="mtoggle" aria-expanded={open} disabled={replay !== null} onClick={onToggle}>
          {open ? "Hide meeting" : "Show meeting"}
          <span className={`chev${open ? " up" : ""}`}>
            <Icon.chev />
          </span>
        </button>
      </div>
      {steps.map((step, i) => {
        const visible = replay ? i < replay.shown : open || step.folded === true;
        // Kit's card stays mounted through a replay, only hidden: it can be the live signature card mid-signing.
        if (!visible && step.key !== "kit") return null;
        return (
          <div key={step.key} className="step" hidden={!visible}>
            {step.node}
          </div>
        );
      })}
      {replay?.typing && <Typing agent={replay.typing} />}
    </div>
  );
}

/**
 * A meeting that held the range, known only by its one-message summary on the topic (the server that ran it has
 * restarted since, so the full meeting is not served). Kit's reason, the gates that held it, and the proof.
 */
export function HeldBlock({
  logged,
  index,
}: {
  logged: Logged<Extract<Logged["entry"], { kind: "hold" }>>;
  index: number;
}) {
  const h = logged.entry.hold;
  const guard = holdGuard(h);
  const outside = holdOutside(h);
  const blocked = guard !== null && !guard.passed;
  const hcs = { label: `${hcsLabel(logged.sequenceNumbers)} · hold`, url: hashscanTxUrl(logged.transactionId) };
  return (
    <div className="meeting" data-meeting={logged.entry.id} data-held="summary">
      <div className="council in">
        <span className="stack">
          <Avatar agent="lumen" size={22} />
          <Avatar agent="nyx" size={22} />
          <Avatar agent="kit" size={22} />
        </span>
        <b>
          Council #{index} · {timeText(h.startedAt)}
        </b>
        <WakeChip wake={h.wake} wakeOn={h.wakeOn} />
        {blocked ? (
          <span className="pill coral">Blocked</span>
        ) : (
          h.nyx === "oppose" && <span className="pill coral">Nyx objects</span>
        )}
      </div>
      {outside.length > 0 && <AgentMessage agent="lumen" mood="think" card={<OutsideCard rows={outside} />} />}
      {blocked && (
        <AgentMessage agent="nyx" mood="alert" card={<GuardCard guard={guard} hcs={hcs} />}>
          {GUARD_LINE}
        </AgentMessage>
      )}
      <AgentMessage
        agent="kit"
        card={
          <div className="card ocard" data-card="outcome">
            <div className="hd">
              <b>Range held</b>
              <span className="pill grey">Held</span>
              <span className="num when">{timeText(h.decidedAt)}</span>
            </div>
            <div>
              {h.blocks.length > 0 && (
                <div className="kv why">
                  <span className="k">Held by</span>
                  <span className="v">{h.blocks.join(", ")}</span>
                </div>
              )}
              <div className="kv">
                <span className="k">On the log</span>
                <span className="v">Summary · the full meeting is not kept for holds</span>
              </div>
            </div>
            <div className="links">
              <HcsLink label={hcs.label} url={hcs.url} />
            </div>
          </div>
        }
      >
        {h.why || "The council held the range."}
      </AgentMessage>
    </div>
  );
}

/** A tier change line in the chat: diamonds before and after, who changed it, and its proof. */
export function TierChangeCard({ event, cap }: { event: TierEvent; cap: Tier }) {
  return (
    <div className="mini tierline" data-card="tier-change">
      <Pips n={event.from} cap={cap} />
      <span>→</span>
      <Pips n={event.to} cap={cap} />
      <b className="num" style={{ color: "var(--text)" }}>
        Tier {event.from} → {event.to}
      </b>
      <span className={`pill ${event.by === "owner" ? "lilac" : "grey"}`}>
        {event.by === "owner" ? (event.signed ? "Signed by you" : "Set by you") : "By results"}
      </span>
      <span style={{ marginLeft: "auto" }}>
        {event.hcs ? (
          <HcsLink label={event.hcs.label} url={event.hcs.url} />
        ) : (
          <span className="pill amber" title="The tier API comes with DES-828 and DES-829">
            Simulated · this browser only
          </span>
        )}
      </span>
    </div>
  );
}

/**
 * A tier step the scorer took (DES-828), shown as its own scene: a "Scoring" divider, Nyx with the scorer's reason
 * (written by code, with the numbers), the tier card, and Kit on what changes. The scorer does not vote: it compares
 * each move with just holding, drops a tier after one move more than 1% worse, and climbs after 4 good calls of 5.
 */
export function ScoringBlock({ event, cap, value }: { event: TierEvent; cap: Tier; value: number | null }) {
  const down = event.to < event.from;
  const reason = event.reason ? `${event.reason.replace(/[.\s]+$/, "")}.` : `Tier ${event.from} → ${event.to}.`;
  return (
    <div className="meeting" data-scoring={down ? "down" : "up"}>
      <div className="council in">
        <span className="stack">
          <Avatar agent="nyx" size={22} />
        </span>
        <b>{timeText(event.at)} · Scoring</b>
        <span className="pill amber wake">
          <Icon.eye />
          Scheduled scoring
        </span>
        <span className={`pill ${down ? "coral" : "mint"}`}>{down ? "Tier down" : "Tier up"}</span>
      </div>
      <AgentMessage agent="nyx" mood={down ? "alert" : "happy"}>
        Scored our calls against just holding. {reason}
        <span className="tools">
          <code className="tool">track_record</code>
        </span>
      </AgentMessage>
      <AgentMessage agent="nyx" card={<TierChangeCard event={event} cap={cap} />}>
        {down ? "No vote on this one. " : ""}Tier {event.to} now:{" "}
        {tierPolicy(event.to).share === 0 ? "you sign every move" : `alone ${aloneLimit(event.to, value)}`}.
      </AgentMessage>
      <AgentMessage agent="kit" mood={down ? undefined : "happy"}>
        {down
          ? "Fair. Bigger moves come to you again. We climb back after 4 good calls out of 5, or you can raise it yourself with a signature."
          : `Tier ${event.to} from the next council. Lowering it stays yours, any time.`}
      </AgentMessage>
    </div>
  );
}

/** The tier picker: lowering applies now, raising goes to a signature. */
export function TierSheet({
  current,
  cap,
  value,
  onClose,
  onApply,
  onCap,
}: {
  current: Tier;
  cap: Tier;
  value: number | null;
  onClose(): void;
  onApply(to: Tier): void;
  /** Opens the Cap sheet (the right column, where the cap button sits, is hidden on a phone). */
  onCap?: () => void;
}) {
  const [pick, setPick] = useState<Tier>(current);
  const move = tierMove(current, pick);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <div className="sheet-bg">
      <div className="sheet tiersheet" role="dialog" aria-label="Change tier">
        <div className="hd">
          <Avatar agent="nyx" size={36} />
          <span className="title">Change tier</span>
          <span className="pill grey num" style={{ marginLeft: "auto" }}>
            Now Tier {current}
          </span>
        </div>
        {TIERS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`opt${pick === t.id ? " on" : ""}`}
            aria-pressed={pick === t.id}
            onClick={() => setPick(t.id)}
          >
            <Pips n={t.id} cap={3} />
            <span className="lb">
              <b className="num">
                Tier {t.id}
                {t.id > cap && <span className="pill amber capover">Above your cap</span>}
              </b>
              <span className="sm num">
                {t.id === 0
                  ? "You sign every move"
                  : `Alone ${aloneLimit(t.id, value)} · shift ${t.maxShift}× · ${t.cooldownMin} min`}
              </span>
            </span>
            <span className="sm">
              {t.id < current ? (
                "Instant"
              ) : t.id > current ? (
                <>
                  <Icon.lock /> Sign
                </>
              ) : (
                "Current"
              )}
            </span>
          </button>
        ))}
        <div className="acts2">
          {onCap && (
            <button type="button" className="btn ghost sm capopen" onClick={onCap}>
              Cap · Tier {cap}
              <Icon.chev />
            </button>
          )}
          <button type="button" className="btn ghost sm" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className={`btn sm${move === "same" ? "" : " primary"}`}
            disabled={move === "same"}
            onClick={() => onApply(pick)}
          >
            {move === "raise" ? (
              <>
                <Icon.lock />
                Raise · needs your signature
              </>
            ) : move === "lower" ? (
              "Lower now"
            ) : (
              "No change"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

/** What each cap lets the agents reach by results (the design's names). */
const CAP_NAMES = ["Ask me every time", "Small moves", "Medium moves", "Big moves"] as const;

/**
 * Where the cap change is: `signing` while MetaMask is open, `sending` once it left and the chain has not answered.
 * `target` is the cap being set (kept so the sheet shows it again when reopened meanwhile).
 */
export type CapStep = {
  state: "idle" | "signing" | "sending";
  target: Tier | null;
  note: string | null;
  txUrl: string | null;
};

export const CAP_IDLE: CapStep = { state: "idle", target: null, note: null, txUrl: null };

/**
 * The cap picker: the highest tier the agents climb to by results. For a vault on chain the owner's MetaMask sends
 * `setTierCeiling` either way (the contract takes it from the owner only); a demo vault changes it on this screen.
 */
export function CapSheet({
  cap,
  tier,
  wallet,
  step,
  onClose,
  onApply,
}: {
  cap: Tier;
  tier: Tier;
  /** True when the owner's MetaMask sends it. */
  wallet: boolean;
  step: CapStep;
  onClose(): void;
  onApply(to: Tier): void;
}) {
  const [pick, setPick] = useState<Tier>(step.target ?? cap);
  const busy = step.state !== "idle";
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape" && step.state !== "signing") onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose, step.state]);
  const same = pick === cap;
  return (
    <div className="sheet-bg">
      <div className="sheet tiersheet" role="dialog" aria-label="Cap">
        <div className="hd">
          <Avatar agent="nyx" size={36} />
          <span className="title">Cap</span>
          <span className="pill grey num" style={{ marginLeft: "auto" }}>
            Now Tier {cap}
          </span>
        </div>
        <div className="rtitle">CLIMBS BY RESULTS UP TO</div>
        {TIERS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`opt${pick === t.id ? " on" : ""}`}
            aria-pressed={pick === t.id}
            disabled={busy}
            onClick={() => setPick(t.id)}
          >
            <Pips n={t.id} cap={3} />
            <span className="lb">
              <b className="num">Tier {t.id}</b>
              <span className="sm">{CAP_NAMES[t.id]}</span>
            </span>
            <span className="sm">
              {t.id === cap ? "Current" : tierAfterCap(tier, cap, t.id) !== tier ? `Tier ${tier} drops to ${t.id}` : ""}
            </span>
          </button>
        ))}
        <div className="note">
          Results move the tier up one step at a time, never past the cap. You can still set any tier yourself.
        </div>
        {(step.note || step.txUrl) && (
          <div className="note" role="status">
            {step.note}
            {step.txUrl && (
              <>
                {step.note ? " " : ""}
                <a className="link" href={step.txUrl} target="_blank" rel="noreferrer">
                  Transaction
                  <Icon.ext />
                </a>
              </>
            )}
          </div>
        )}
        <div className="acts2">
          <button type="button" className="btn ghost sm" onClick={onClose} disabled={step.state === "signing"}>
            Close
          </button>
          <button
            type="button"
            className={`btn sm${same && !busy ? "" : " primary"}`}
            disabled={same || busy}
            onClick={() => onApply(pick)}
          >
            {step.state === "signing" ? (
              "Confirm in MetaMask…"
            ) : step.state === "sending" ? (
              "Waiting for the chain…"
            ) : same ? (
              "No change"
            ) : wallet ? (
              <>
                <Icon.lock />
                Set cap · confirm in MetaMask
              </>
            ) : (
              "Set cap"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * `replaced`: the tier changed (or another raise started) before this card was answered, so it no longer applies.
 * `sending`: the owner's `setTier` left MetaMask; the chain and the scorer have not answered yet.
 */
export type RaiseStatus = "waiting" | "signing" | "sending" | "signed" | "rejected" | "replaced";

/**
 * The signature card for a raise, in the same frame as a move's (DES-829): what the agents may then do alone, and the
 * sign button. For a real vault the owner's MetaMask sends the vault's `setTier` (no deadline: the chain has none for
 * it); the demo and simulated vaults answer in `SimulatedTierSign`.
 */
export function RaiseCard({
  chain,
  from,
  to,
  cap,
  value,
  status,
  simulated,
  note,
  links,
  onSign,
  onReject,
  onCheck,
}: {
  chain: ChainKey;
  from: Tier;
  to: Tier;
  cap: Tier;
  value: number | null;
  status: RaiseStatus;
  simulated: boolean;
  note?: { text: string; dim?: boolean } | null;
  links?: ReactNode;
  onSign(): void;
  onReject(): void;
  /** Sent, and the chain did not show it in time: look again (the scorer logs it once it is in). */
  onCheck?: (() => void) | undefined;
}) {
  const t = tierPolicy(to);
  const open = status === "waiting" || status === "signing";
  const badge =
    status === "signed" ? (
      <span className="pill mint">
        <Icon.check />
        Signed · Tier {to}
      </span>
    ) : status === "sending" ? (
      <span className="pill amber">Signed · confirming</span>
    ) : status === "rejected" ? (
      <span className="pill grey">Rejected · stays Tier {from}</span>
    ) : status === "replaced" ? (
      <span className="pill grey">Replaced · the tier changed</span>
    ) : (
      <span className="pill amber">Needs your signature</span>
    );
  return (
    <SignFrame
      card="raise"
      tone={open || status === "sending" ? "wait" : status === "signed" ? "done" : "no"}
      chain={chain}
      title={`Raise to Tier ${to}`}
      badge={badge}
      note={note ?? null}
      links={links}
      actions={
        open ? (
          <>
            {simulated && <span className="pill amber">Simulated</span>}
            <button
              type="button"
              className={`btn primary${status === "signing" ? " pending" : ""}`}
              onClick={onSign}
              disabled={status === "signing"}
            >
              <Icon.lock />
              Sign in MetaMask
            </button>
            <button type="button" className="btn ghost" onClick={onReject} disabled={status === "signing"}>
              Reject
            </button>
          </>
        ) : status === "sending" && onCheck ? (
          <button type="button" className="btn" onClick={onCheck}>
            Check again
          </button>
        ) : null
      }
    >
      <div className="tiers">
        <div className="kv">
          <span className="k">Tier</span>
          <span className="v num">
            <Pips n={from} cap={cap} /> {from} → <Pips n={to} cap={cap} /> {to}
          </span>
        </div>
        <div className="kv">
          <span className="k">Alone, per move</span>
          <span className="v num">{aloneLimit(to, value)}</span>
        </div>
        <div className="kv">
          <span className="k">Range shift</span>
          <span className="v num">{t.maxShift}×</span>
        </div>
        <div className="kv">
          <span className="k">Wait between</span>
          <span className="v num">{t.cooldownMin} min</span>
        </div>
        {to > cap && (
          <div className="kv">
            <span className="k">Your cap</span>
            <span className="v num" style={{ color: "var(--amber)" }}>
              Tier {cap} · going above
            </span>
          </div>
        )}
      </div>
    </SignFrame>
  );
}

/**
 * The wallet step of a raise while the tier API is not live: the same rows MetaMask will show, answered here. Nothing
 * is signed or sent.
 */
export function SimulatedTierSign({
  from,
  to,
  onAnswer,
  onClose,
}: {
  from: Tier;
  to: Tier;
  onAnswer(ok: boolean): void;
  /** Escape: close without answering, the card keeps waiting. */
  onClose(): void;
}) {
  const t = tierPolicy(to);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <div className="sheet-bg">
      <div className="sheet" role="dialog" aria-label={`Raise to Tier ${to}`}>
        <div className="hd">
          <span className="pill amber">Simulated</span>
        </div>
        <div className="title">Raise to Tier {to}</div>
        <div className="note">
          The tier API is not live yet, so nothing is signed or sent. MetaMask asks here once it is.
        </div>
        <div className="rows">
          <div className="kv">
            <span className="k">Tier</span>
            <span className="v num">
              {from} → {to}
            </span>
          </div>
          <div className="kv">
            <span className="k">Share alone</span>
            <span className="v num">{pct(t.share)}</span>
          </div>
          <div className="kv">
            <span className="k">Range shift</span>
            <span className="v num">{t.maxShift}×</span>
          </div>
        </div>
        <div className="acts">
          <button type="button" className="btn" onClick={() => onAnswer(false)}>
            Reject
          </button>
          <button type="button" className="btn primary" onClick={() => onAnswer(true)}>
            Confirm
          </button>
        </div>
      </div>
    </div>
  );
}
