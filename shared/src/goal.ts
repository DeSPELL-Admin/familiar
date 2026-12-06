/**
 * The owner's goal for a vault (DES-932): how far it may trail just holding, how eagerly it moves, and which token the
 * owner wants to end with.
 *
 * A goal only makes the council more careful. Code turns it into rules (`goalRules`): a higher bar for a move, a longer
 * gap between automatic meetings, a hold (and a question to the owner) as the vault falls behind holding, and a
 * tie-break towards the token the owner wants. What the agents may do alone still comes from the tier the contract
 * holds; a goal never raises it, so setting one needs no signature. This round a goal can only be tightened
 * (`goalLoosens`).
 *
 * "Just holding" is the vault's tokens when the owner first set a goal (`GoalBaseline`), valued at today's pool price.
 * Changing the goal keeps that baseline, so a new goal cannot wipe a loss off the books. The goal and its baseline go
 * to the HCS topic as a `goal` entry, and the server reads the last one back after a restart.
 */
import type { ChainKey } from "./chains.ts";
import type { AgentName } from "./decision.ts";
import type { BigIntString, Hex } from "./snapshot.ts";

/** How far the vault may trail just holding, as a fraction (0.03 = 3% behind). Very careful, careful, relaxed. */
export const GOAL_LOSS_LIMITS = [0.01, 0.03, 0.05] as const;
export type GoalLossLimit = (typeof GOAL_LOSS_LIMITS)[number];

/** normal: move when it pays. calm: fewer moves, each with a higher bar. */
export const GOAL_PACES = ["normal", "calm"] as const;
export type GoalPace = (typeof GOAL_PACES)[number];

/**
 * The token the owner wants to end with: no preference, more of token0 or more of token1, the pool's currency0 and
 * currency1 (lower address first). Which is which depends on the pool: Hedera's token0 is USDC and token1 HBAR;
 * Unichain's token0 is ETH and token1 USDC.
 */
export const GOAL_END_TOKENS = ["any", "token0", "token1"] as const;
export type GoalEndToken = (typeof GOAL_END_TOKENS)[number];

/** A goal has no end date: it holds until the owner changes it. */
export interface VaultGoal {
  lossLimit: GoalLossLimit;
  pace: GoalPace;
  endToken: GoalEndToken;
}

/** Share of the loss limit at which the council wakes, holds and offers the owner a wider range (80%). */
export const GOAL_WAKE_AT = 0.8;

/** How much wider the range the council offers the owner at `GOAL_WAKE_AT` is: ±10% around the same center. */
export const GOAL_WIDEN_TO = 0.1;

/**
 * The goal's widen offer: the same center at ±`GOAL_WIDEN_TO` in price, snapped outward to the tick spacing; null when
 * the range is that wide already. A price ratio is the same number of ticks at any price, so the width does not depend
 * on the pool. The council records it and the page works it out again from a hold summary's range.
 */
export function widenRange(
  range: { tickLower: number; tickUpper: number },
  tickSpacing: number,
): { tickLower: number; tickUpper: number } | null {
  const half = Math.ceil(Math.log(1 + GOAL_WIDEN_TO) / Math.log(1.0001));
  const center = (range.tickLower + range.tickUpper) / 2;
  const tickLower = Math.floor((center - half) / tickSpacing) * tickSpacing;
  const tickUpper = Math.ceil((center + half) / tickSpacing) * tickSpacing;
  return tickUpper - tickLower > range.tickUpper - range.tickLower ? { tickLower, tickUpper } : null;
}

/** What "just holding" means: the vault's tokens when the owner first set a goal. Raw amounts. */
export interface GoalBaseline {
  amount0: BigIntString;
  amount1: BigIntString;
  /** Pool price then, token1 per token0. */
  price: number;
  /** ISO time it was taken. */
  at: string;
}

/** One goal the owner set, as the HCS `goal` entry carries it. */
export interface GoalRecord {
  chain: ChainKey;
  vault: Hex;
  goal: VaultGoal;
  /** The goal it replaced, or null for the vault's first. */
  previous: VaultGoal | null;
  baseline: GoalBaseline;
  /** ISO time the owner set it. */
  at: string;
}

/** ok: under 80% of the limit. near: from 80% (the council wakes and holds). over: at the limit (every move stops). */
export type GoalState = "ok" | "near" | "over";

/** Where the vault stands against its goal, from one pool snapshot. */
export interface GoalStatus {
  /** Vault value over the value of just holding, minus 1, both at the pool price: -0.008 = 0.8% behind. */
  vsHold: number;
  /** Loss as a share of the limit: max(0, -vsHold) / lossLimit. 0.8 wakes the council, 1 stops every move. */
  used: number;
  state: GoalState;
  /** The end token's progress: the vault's value counted in that token, at the baseline and now. null for "any". */
  endToken: {
    token: "token0" | "token1";
    symbol: string;
    from: number;
    to: number;
    /** to / from - 1. */
    change: number;
  } | null;
  /** The snapshot it was computed from. */
  snapshotHash: Hex;
  at: string;
}

/** What a goal changes in the council. Without a goal the rules are `BASE_RULES`, the council as before goals. */
export interface GoalRules {
  /** A move must beat holding by this many times its cost (and by 0.1% of the vault). */
  thresholdMultiple: number;
  /** Least minutes from a vault's last meeting to an automatic one. */
  meetingGapMin: number;
  /** Loss vs holding (positive fraction) at which the council wakes and holds, offering the owner a wider range. */
  wakeAt: number | null;
  /** Loss vs holding at which every move stops and the owner is asked first. */
  stopAt: number | null;
  /** When two ranges score the same, the one that ends with more of this token. */
  prefer: "token0" | "token1" | null;
}

export const BASE_RULES: GoalRules = {
  thresholdMultiple: 2,
  meetingGapMin: 30,
  wakeAt: null,
  stopAt: null,
  prefer: null,
};

export function goalRules(goal: VaultGoal | null): GoalRules {
  if (!goal) return BASE_RULES;
  const calm = goal.pace === "calm";
  return {
    thresholdMultiple: calm ? 3 : BASE_RULES.thresholdMultiple,
    meetingGapMin: calm ? 60 : BASE_RULES.meetingGapMin,
    wakeAt: goal.lossLimit * GOAL_WAKE_AT,
    stopAt: goal.lossLimit,
    prefer: goal.endToken === "any" ? null : goal.endToken,
  };
}

/** The state for a share of the limit used. */
export function goalState(used: number): GoalState {
  if (used >= 1) return "over";
  if (used >= GOAL_WAKE_AT) return "near";
  return "ok";
}

export function isVaultGoal(value: unknown): value is VaultGoal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { lossLimit, pace, endToken, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    (GOAL_LOSS_LIMITS as readonly unknown[]).includes(lossLimit) &&
    (GOAL_PACES as readonly unknown[]).includes(pace) &&
    (GOAL_END_TOKENS as readonly unknown[]).includes(endToken)
  );
}

/** A part of a goal change that loosens it: a larger loss limit, calm back to normal, or no goal at all. */
export type GoalLoosening = "lossLimit" | "pace" | "goal";

/**
 * What in the change from `previous` to `next` loosens the goal (empty when it only tightens or keeps it). The end
 * token is a preference between equal scores, so changing it loosens nothing.
 */
export function goalLoosens(previous: VaultGoal | null, next: VaultGoal | null): GoalLoosening[] {
  if (!previous) return [];
  if (!next) return ["goal"];
  const out: GoalLoosening[] = [];
  if (next.lossLimit > previous.lossLimit) out.push("lossLimit");
  if (previous.pace === "calm" && next.pace === "normal") out.push("pace");
  return out;
}

export function sameGoal(a: VaultGoal | null, b: VaultGoal | null): boolean {
  if (!a || !b) return a === b;
  return a.lossLimit === b.lossLimit && a.pace === b.pace && a.endToken === b.endToken;
}

/** One line of the goal card: what an agent judges by under the new goal, and what it judged by before. */
export interface GoalLine {
  agent: AgentName;
  now: string;
  /** The rule before, or null when the change leaves this agent's rule as it was. */
  was: string | null;
}

export interface GoalSymbols {
  token0: string;
  token1: string;
}

/** "−3%" for 0.03 (a real minus sign, as on the screen). */
export function formatLoss(fraction: number): string {
  const pct = Math.round(fraction * 1000) / 10;
  return `−${pct}%`;
}

function nyxLine(goal: VaultGoal | null): string {
  if (!goal) return "No loss limit vs. holding";
  return `Hold when the loss nears ${formatLoss(goal.lossLimit)} vs. holding`;
}

function kitLine(goal: VaultGoal | null): string {
  const rules = goalRules(goal);
  const every = rules.meetingGapMin >= 60 ? "hourly" : `every ${rules.meetingGapMin} min`;
  return `Meet at most ${every}; move only if gain ≥ ${rules.thresholdMultiple}× cost`;
}

/** A dollar token (USDC, USDT, DAI…): the owner keeps it rather than stacks it. */
export function isDollarSymbol(symbol: string): boolean {
  return /^(t?usd|dai)/i.test(symbol);
}

/**
 * "Stack HBAR" or "Keep USDC" for the end token, by what the token is rather than where it sits in the pool: on Hedera
 * the pool's token0 is USDC (its address sorts first), on Unichain it is ETH.
 */
export function endTokenLabel(symbol: string): string {
  return isDollarSymbol(symbol) ? `Keep ${symbol}` : `Stack ${symbol}`;
}

function lumenLine(goal: VaultGoal | null, symbols: GoalSymbols): string {
  const prefer = goalRules(goal).prefer;
  if (prefer === null) return "Pick the best score";
  const symbol = symbols[prefer];
  return `When gains tie, prefer ranges that ${isDollarSymbol(symbol) ? "keep" : "stack"} ${symbol}`;
}

/**
 * The goal card's lines (one per agent, in Nyx, Kit, Lumen order) for a change from `previous` to `next`. Written by
 * code from the rules, so the card, the chat and the meeting say the same thing.
 */
export function describeGoal(previous: VaultGoal | null, next: VaultGoal | null, symbols: GoalSymbols): GoalLine[] {
  const line = (agent: AgentName, text: (g: VaultGoal | null) => string): GoalLine => {
    const now = text(next);
    const was = text(previous);
    return { agent, now, was: was === now ? null : was };
  };
  return [line("nyx", nyxLine), line("kit", kitLine), line("lumen", (g) => lumenLine(g, symbols))];
}

/** Short chips for a goal: "−3% vs. holding", "Calm", "Stack HBAR". */
export function goalChips(goal: VaultGoal, symbols: GoalSymbols): string[] {
  const chips = [`${formatLoss(goal.lossLimit)} vs. holding`, goal.pace === "calm" ? "Calm" : "Normal"];
  if (goal.endToken !== "any") chips.push(endTokenLabel(symbols[goal.endToken]));
  return chips;
}
