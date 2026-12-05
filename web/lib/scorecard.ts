/**
 * The scorer's view of one vault (`GET /scorer/vault`, DES-828) as the track record reads it: each move scored against
 * just holding, and each agent's result with its ERC-8004 entry. Only the fields the screen reads are typed here; the
 * server's own types live with the scorer.
 */

export type ScoreStatus = "hold" | "waiting" | "not-executed" | "pending" | "scored" | "unscorable";
export type ScoredAgent = "lumen" | "nyx" | "kit";

export interface AgentScore {
  agent: ScoredAgent;
  /** Kit and Nyx: share of the vault (above 0 = better than the alternative). Lumen: forecast accuracy, 0 to 1. */
  value: number;
  basis: string;
  /** The ERC-8004 entry this result went to, once it is written. */
  feedback: { agentId: string; link: string } | null;
}

export interface ScoredDecision {
  meetingId: string;
  status: ScoreStatus;
  decidedAt: string;
  dueAt: string | null;
  scoredAt: string | null;
  /** The vault's result: (moved − held) / start. Null until scored, and always for holds. */
  vsHold: number | null;
  agents: AgentScore[];
}

export interface ScorerVault {
  decisions: ScoredDecision[];
  progress: { scored: number; winsOfLast5: number };
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const isTimeOrNull = (x: unknown): boolean => x === null || x === undefined || isTime(x);
const STATUSES = new Set<string>(["hold", "waiting", "not-executed", "pending", "scored", "unscorable"]);
const AGENTS = new Set<string>(["lumen", "nyx", "kit"]);

function readAgent(x: unknown): AgentScore | null {
  if (!isObj(x) || typeof x.agent !== "string" || !AGENTS.has(x.agent)) return null;
  if (typeof x.value !== "number" || !Number.isFinite(x.value) || typeof x.basis !== "string") return null;
  const f = x.feedback;
  const feedback =
    isObj(f) && typeof f.link === "string" && /^https:\/\//.test(f.link)
      ? { agentId: typeof f.agentId === "string" ? f.agentId : "", link: f.link }
      : null;
  return { agent: x.agent as ScoredAgent, value: x.value, basis: x.basis, feedback };
}

function readDecision(x: unknown): ScoredDecision | null {
  if (!isObj(x) || typeof x.meetingId !== "string" || typeof x.status !== "string" || !STATUSES.has(x.status)) {
    return null;
  }
  if (!isTime(x.decidedAt) || !isTimeOrNull(x.dueAt) || !isTimeOrNull(x.scoredAt)) return null;
  const vsHold = typeof x.vsHold === "number" && Number.isFinite(x.vsHold) ? x.vsHold : null;
  const agents = Array.isArray(x.agents) ? x.agents.map(readAgent).filter((a): a is AgentScore => a !== null) : [];
  return {
    meetingId: x.meetingId,
    status: x.status as ScoreStatus,
    decidedAt: x.decidedAt,
    dueAt: (x.dueAt as string | null | undefined) ?? null,
    scoredAt: (x.scoredAt as string | null | undefined) ?? null,
    vsHold,
    agents,
  };
}

/** The scorer's answer as a scorecard, keeping the decisions it can read. Null when it is not a vault view. */
export function readScorerVault(body: unknown): ScorerVault | null {
  if (!isObj(body) || !Array.isArray(body.decisions)) return null;
  const p = isObj(body.progress) ? body.progress : {};
  return {
    decisions: body.decisions.map(readDecision).filter((d): d is ScoredDecision => d !== null),
    progress: {
      scored: typeof p.scored === "number" ? p.scored : 0,
      winsOfLast5: typeof p.winsOfLast5 === "number" ? p.winsOfLast5 : 0,
    },
  };
}

/** A share as the percent shown, rounded to `digits` places; -0 when a small loss rounds away. */
const shown = (share: number, digits: number) => Number((share * 100).toFixed(digits));

/**
 * A share of the vault as a signed percent: 0.0042 → "+0.42%". One that rounds to zero is "0.00%", with no sign: a
 * loss of 0.0012% is not shown as a loss of nothing.
 */
export const pct = (share: number, digits = 2) => {
  const value = shown(share, digits);
  const text = `${Math.abs(value).toFixed(digits)}%`;
  return value > 0 ? `+${text}` : value < 0 ? `−${text}` : text;
};

/** Moves scored against holding: how many, how many beat it, and the results added up (null before any). */
export interface BeatHolding {
  scored: number;
  beat: number;
  total: number | null;
}

/** Moves scored against holding, as the Track record counts them. */
export function beatHolding(view: ScorerVault | null): BeatHolding {
  const scored = (view?.decisions ?? []).filter((d) => d.status === "scored" && d.vsHold !== null);
  return {
    scored: scored.length,
    beat: scored.filter((d) => (d.vsHold ?? 0) > 0).length,
    total: scored.length ? scored.reduce((sum, d) => sum + (d.vsHold ?? 0), 0) : null,
  };
}

export type ResultTone = "mint" | "coral" | "dim";

/** The tone of a share as `pct` shows it: one that rounds to zero is neither gain nor loss. */
export const toneOf = (share: number, digits = 2): ResultTone => {
  const value = shown(share, digits);
  return value > 0 ? "mint" : value < 0 ? "coral" : "dim";
};

/**
 * The position card's "Agent moves vs. holding" line: the Track record's beat-holding numbers, the results added up
 * as the value and how many beat holding under the name, e.g. "+0.68%" and "1 of 2 beat". Nothing new is worked out;
 * before any scored move it says so.
 */
export function agentMovesLine(b: BeatHolding): { value: string; count: string | null; tone: ResultTone } {
  if (b.scored === 0 || b.total === null) return { value: "No scored moves yet", count: null, tone: "dim" };
  return { value: pct(b.total), count: `${b.beat} of ${b.scored} beat`, tone: toneOf(b.total) };
}

/** The "vs. holding" cell of a decision row: the score, or why there is none yet. */
export function resultCell(d: ScoredDecision | undefined, time: (iso: string) => string): [string, ResultTone] | null {
  if (!d) return null;
  switch (d.status) {
    case "scored":
      return d.vsHold === null ? ["Scored", "dim"] : [pct(d.vsHold), toneOf(d.vsHold)];
    case "hold":
      return ["Held · not scored", "dim"];
    case "pending":
      return [d.dueAt ? `Scored at ${time(d.dueAt)}` : "Scoring soon", "dim"];
    case "waiting":
      return ["Waiting for the move", "dim"];
    case "not-executed":
      return ["Not executed · not scored", "dim"];
    case "unscorable":
      return ["Could not be scored", "dim"];
  }
}

export interface AgentCard {
  agent: ScoredAgent;
  role: string;
  /** The big number: wins of scored for Kit and Nyx, average accuracy for Lumen. Null before any result. */
  headline: string | null;
  tone: ResultTone;
  /** One line on what the number means, with the latest basis when there is one. */
  line: string;
  /** The latest ERC-8004 entry for this agent. */
  entry: { agentId: string; link: string } | null;
}

const ROLES: Record<ScoredAgent, string> = {
  lumen: "Range forecast",
  nyx: "Objections",
  kit: "Vault result · moves the tier",
};

/** One card per agent: every scored result it got on this vault, newest entry linked. */
export function agentCards(view: ScorerVault | null): AgentCard[] {
  const decisions = [...(view?.decisions ?? [])].sort(
    (a, b) => Date.parse(b.scoredAt ?? b.decidedAt) - Date.parse(a.scoredAt ?? a.decidedAt),
  );
  return (["lumen", "nyx", "kit"] as const).map((agent) => {
    const results = decisions.flatMap((d) => d.agents.filter((a) => a.agent === agent));
    const entry = results.find((r) => r.feedback)?.feedback ?? null;
    const latest = results[0];
    if (!latest) {
      return { agent, role: ROLES[agent], headline: null, tone: "dim", line: "No scored calls yet.", entry };
    }
    if (agent === "lumen") {
      const avg = results.reduce((s, r) => s + r.value, 0) / results.length;
      return {
        agent,
        role: ROLES[agent],
        headline: `${Math.round(avg * 100)}%`,
        tone: "dim",
        line: `Average forecast accuracy over ${results.length} call${results.length === 1 ? "" : "s"}. Latest: ${latest.basis}.`,
        entry,
      };
    }
    const wins = results.filter((r) => r.value > 0).length;
    const total = results.reduce((s, r) => s + r.value, 0);
    return {
      agent,
      role: ROLES[agent],
      headline: `${wins} / ${results.length}`,
      tone: toneOf(total),
      line:
        agent === "kit"
          ? `Scored calls that beat just holding, ${pct(total)} added up.`
          : `Right on ${wins} of ${results.length}, ${pct(total)} added up. Latest: ${latest.basis}.`,
      entry,
    };
  });
}
