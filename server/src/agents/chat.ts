/**
 * Sorting the owner's chat messages. Questions go to Kit alone; a request to act ("move now") opens a meeting; tier
 * changes never open a meeting: lowering goes straight to the scorer, raising becomes a signature request.
 */
import { isTier, type Tier } from "@familiar/shared";

export type ChatRoute =
  | { kind: "question" }
  | { kind: "action" }
  | { kind: "lower-tier"; toTier: Tier | null }
  | { kind: "raise-tier"; toTier: Tier | null };

const LOWER = [
  /\b(lower|reduce|decrease|drop)\b.*\btier\b/i,
  /\btier\b.*\bdown\b/i,
  /(단계|티어).*(내려|낮춰|낮추|내리)/,
];
const RAISE = [/\b(raise|increase|bump)\b.*\btier\b/i, /\btier\b.*\bup\b/i, /(단계|티어).*(올려|높여|높이|올리)/];
const ACT = [
  /\b(move|rebalance|re-center|recenter)\b.*\bnow\b/i,
  /^\s*(please\s+)?(move|rebalance|re-?center)\b/i,
  /(지금|당장|바로)\s*.*(옮겨|이동해|재조정해|리밸런싱해)/,
  /(옮겨|이동해|재조정해|리밸런싱해)\s*(줘|주세요|주라|라)?\s*[.!]*\s*$/,
];

function targetTier(text: string): Tier | null {
  const match = text.match(/\btier\s*([0-3])\b/i) ?? text.match(/([0-3])\s*단계/) ?? text.match(/티어\s*([0-3])/);
  const n = match ? Number(match[1]) : null;
  return isTier(n) ? n : null;
}

export function routeMessage(text: string): ChatRoute {
  if (LOWER.some((re) => re.test(text))) return { kind: "lower-tier", toTier: targetTier(text) };
  if (RAISE.some((re) => re.test(text))) return { kind: "raise-tier", toTier: targetTier(text) };
  // A question mark wins: "should you move now?" asks, it does not order.
  if (/[?？]\s*$/.test(text)) return { kind: "question" };
  if (ACT.some((re) => re.test(text))) return { kind: "action" };
  return { kind: "question" };
}
