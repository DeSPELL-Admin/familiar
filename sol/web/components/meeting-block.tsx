"use client";

import { shortenMeeting } from "@familiar/sol-agent/tool-errors";
import { useEffect, useMemo, useRef, useState } from "react";
import { getAgent, useAgent } from "../lib/agent-api.ts";
import type { Job, MarketReplayStamp, MeetingRecord, MeetingSummary, SignatureRequest } from "../lib/api-types.ts";
import { explorerTx } from "../lib/devnet-vault-client.ts";
import { FORCED_TEXT } from "../lib/ledger.ts";
import { meetingSteps, replayRead, STEP_GAP_MS, turnsOf, typingMs, wakeChip } from "../lib/meeting-thread.ts";
import { choiceWords } from "../lib/position.ts";
import { requestText, when } from "../lib/sign-request.ts";
import { ENDPOINT } from "../lib/wallet.tsx";
import type { AgentKey } from "./characters.tsx";
import { AgentMessage, CouncilDivider, Typing } from "./chat.tsx";
import { Icon } from "./icons.tsx";
import { Links, MemoLink, Wake } from "./vault-cards.tsx";

const JOB_LABEL: Record<Job, string> = { lp: "LP", rebalance: "Rebalance", hedge: "Hedge", lst: "LST" };

/** Outcomes whose reason the owner needs to see on any meeting (a check stopped the job, or a send failed). */
const EXPLAINED = new Set(["blocked", "failed"]);
/** On the newest meeting, why each job held too: "why didn't it move?" is the first question there. */
const EXPLAINED_LATEST = new Set(["blocked", "failed", "held"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The reason behind each job's outcome, from the meeting's full record. */
export function outcomeReasons(record: MeetingRecord | null): Partial<Record<Job, string>> {
  const out: Partial<Record<Job, string>> = {};
  for (const d of record?.decisions ?? []) {
    const o = d.outcome;
    if ((o.status === "blocked" || o.status === "failed" || o.status === "held") && o.reason) out[d.job] = o.reason;
  }
  return out;
}

/** What replayed and what stayed live, in one line under the meeting's title. */
export function replayText(replay: MarketReplayStamp): string {
  const hour = `${replay.at.slice(0, 10)} ${replay.at.slice(11, 16)} UTC`;
  return `Market inputs: ${replay.pool} at ${hour} (replay hour ${replay.hour}${replay.ended ? ", the window's last" : ""}), scaled to the devnet pool's price. The vault, its tokens and every transaction are live devnet.`;
}

/**
 * One council meeting as a chat (DES-1045), like the demo and the Ethereum vault: a title line (who met, when, why it
 * woke), then what Lumen, Nyx and Kit said in the meeting, with the decision card under Kit's last line. Folded, only
 * the card shows under Kit; "Show meeting" reads the meeting's record and shows the lines. `play` (a meeting that came
 * while the screen was open) opens it and brings its lines one by one with the typing dots, as Replay does.
 */
export function MeetingBlock({
  base,
  meeting,
  latest,
  play,
  requests,
}: {
  base: string;
  meeting: MeetingSummary;
  latest: boolean;
  play: boolean;
  requests: SignatureRequest[];
}) {
  // Open: the newest meeting until the owner folds or opens it themselves. A meeting that is no longer the newest folds
  // back unless the owner opened it.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? latest;
  // While playing: how many lines are back and who is typing the next one (Lumen opens, while the lines are read).
  const [replay, setReplay] = useState<{ shown: number; typing: AgentKey | null } | null>(
    play ? { shown: 0, typing: "lumen" } : null,
  );
  const shown = latest ? EXPLAINED_LATEST : EXPLAINED;
  const explain = meeting.lines.some((l) => shown.has(l.status));
  // The summary carries each line's status only: the lines said and the reasons come from the full meeting, read only
  // when they show.
  const path = `${base}/meetings/${encodeURIComponent(meeting.id)}`;
  const record = useAgent<MeetingRecord>(open || replay || explain ? path : null);
  // A record Replay read itself, when the hook's last read had failed (the hook keeps a failed answer until a read works).
  const [fetched, setFetched] = useState<MeetingRecord | null>(null);
  // The summaries are read again on a timer: when a line's status changes, read its reasons again too.
  const statuses = meeting.lines.map((l) => l.status).join(",");
  const reload = record.reload;
  const firstStatuses = useRef(statuses);
  useEffect(() => {
    if (statuses !== firstStatuses.current) reload();
  }, [statuses, reload]);
  const raw = record.state === "ok" ? record.data : fetched;
  // A meeting stored before DES-1073 carries CoinGecko's full error once per failed tool: shown in the short words.
  // The agent serves the record as stored (its Memo hashes it), so the page does the shortening.
  const full = useMemo(() => (raw ? shortenMeeting(raw) : null), [raw]);
  const steps = meetingSteps(turnsOf(full, meeting.id));
  const ready = full !== null && full.id === meeting.id;

  // A play asked for (a new meeting, or Replay) waits for the meeting's lines, then brings them one by one.
  const [wantPlay, setWantPlay] = useState(play);
  const run = useRef(0);
  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  useEffect(() => {
    if (!wantPlay) return;
    if (!ready) {
      if (record.state === "missing" || record.state === "offline") {
        // The lines can't be read: show the meeting as it is, folded or not, with the card.
        setWantPlay(false);
        setReplay(null);
      }
      return;
    }
    setWantPlay(false);
    const me = ++run.current;
    void (async () => {
      const list = stepsRef.current;
      for (const [i, step] of list.entries()) {
        setReplay({ shown: i, typing: step.agent });
        await sleep(typingMs(step.text));
        if (run.current !== me) return;
        setReplay({ shown: i + 1, typing: null });
        await sleep(STEP_GAP_MS);
        if (run.current !== me) return;
      }
      setReplay(null);
    })();
  }, [wantPlay, ready, record.state]);
  const replayMeeting = async () => {
    setToggled(true);
    setReplay({ shown: 0, typing: "lumen" });
    if (replayRead(ready, record.state) === "read") {
      const me = ++run.current;
      const again = await getAgent<MeetingRecord>(path);
      if (run.current !== me) return;
      if (again.state !== "ok") {
        setReplay(null);
        return;
      }
      setFetched(again.data);
    }
    setWantPlay(true);
  };

  const chip = wakeChip(meeting.wake);
  const card = <DecisionCard meeting={meeting} requests={requests} reasons={outcomeReasons(full)} explain={shown} />;
  const busy = replay !== null;
  // What the owner sees: a meeting playing its lines is open, whatever it goes back to after.
  const shownOpen = open || busy;
  return (
    <div className="meeting" data-card="meeting" data-meeting={meeting.id} data-open={shownOpen ? "true" : "false"}>
      <CouncilDivider
        text={`Council #${meeting.number} · ${when(meeting.endedAt)}`}
        extra={
          <>
            <Wake kind={chip.kind} text={chip.text} />
            {meeting.marketReplay && (
              <span className="pill lilac" data-replay="true">
                Mainnet replay
              </span>
            )}
            <button
              type="button"
              className="replay"
              disabled={busy}
              aria-label={`Replay council #${meeting.number}`}
              onClick={() => void replayMeeting()}
            >
              <Icon.replay />
              Replay
            </button>
            <button
              type="button"
              className="mtoggle"
              aria-expanded={shownOpen}
              disabled={busy}
              onClick={() => setToggled(!open)}
            >
              {shownOpen ? "Hide meeting" : "Show meeting"}
              <span className={`chev${shownOpen ? " up" : ""}`}>
                <Icon.chev />
              </span>
            </button>
          </>
        }
      />
      {meeting.marketReplay && (
        <span className="note mreplay" data-replay-note="true">
          {replayText(meeting.marketReplay)}
        </span>
      )}
      {open && !ready && !busy && record.state !== "ok" && (
        <span className="note" data-meeting-lines="reading">
          {record.state === "loading" ? "Reading what the council said…" : "What the council said can’t be read now."}
        </span>
      )}
      {(open || busy) && ready
        ? steps.map((step, i) => {
            const visible = busy ? i < (replay?.shown ?? 0) : true;
            if (!visible) return null;
            return (
              <AgentMessage
                key={step.key}
                agent={step.agent}
                tag={step.job ? <span className="re">on {JOB_LABEL[step.job]}</span> : undefined}
                card={step.card ? card : undefined}
              >
                {step.text ?? undefined}
              </AgentMessage>
            );
          })
        : !busy && <AgentMessage agent="kit" card={card} />}
      {busy && replay?.typing && <Typing agent={replay.typing} />}
    </div>
  );
}

/** What the meeting decided for each job and what came of it: the card under Kit's last line. */
function DecisionCard({
  meeting,
  requests,
  reasons,
  explain,
}: {
  meeting: MeetingSummary;
  requests: SignatureRequest[];
  reasons: Partial<Record<Job, string>>;
  explain: ReadonlySet<string>;
}) {
  return (
    <div className="card cardpad" data-card="decision">
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {meeting.lines.map((l) => (
          <span key={l.job} data-line={l.job}>
            {JOB_LABEL[l.job]} · {choiceWords(l.choice)} · <b>{l.status.replace(/-/g, " ")}</b>
            {l.status === "needs-signature" &&
              (() => {
                const r = requests.find((q) => q.meeting === meeting.id && q.job === l.job);
                const text = requestText(r);
                return text ? (
                  <span className="note" data-request={r?.status}>
                    {" "}
                    · {text}
                    {r?.signature && (
                      <>
                        {" "}
                        <a href={explorerTx(r.signature, ENDPOINT)} target="_blank" rel="noreferrer">
                          tx ↗
                        </a>
                      </>
                    )}
                  </span>
                ) : null;
              })()}
            {l.status === "executed" && l.explorer && (
              <>
                {" · "}
                <a className="mtx" href={l.explorer} target="_blank" rel="noreferrer" data-tx={l.job}>
                  tx ↗
                </a>
              </>
            )}
            {l.forced && (
              <span className="pill lilac" data-forced="true" style={{ marginLeft: 6 }}>
                {FORCED_TEXT}
              </span>
            )}
            {explain.has(l.status) && reasons[l.job] && (
              <span className="note" data-reason={l.job}>
                {" "}
                · {reasons[l.job]}
              </span>
            )}
          </span>
        ))}
      </div>
      {meeting.memo && (
        <Links>
          <MemoLink memo={meeting.memo} />
        </Links>
      )}
    </div>
  );
}
