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

/**
 * Questions are recognised first, so asking about the tier ("Why did my tier go down?", "티어를 낮추면 어떻게 돼") or
 * about a move ("왜 옮겨") never changes anything. Polite requests phrased as questions ("Can you lower my tier?") are
 * answered, not acted on; the owner can then say it as an instruction.
 */
const QUESTION = [
  /[?？]\s*$/,
  /^\s*(why|what|how|when|where|which|who|whose|should|shall|can|could|would|will|is|are|am|was|were|do|does|did|may|might|has|have)\b/i,
  /(왜|뭐|뭘|무엇|무슨|어떻게|어때|언제|얼마|어디|몇)/,
  /(까|나요|니|냐|는지|도 ?돼|도 ?되나|도 ?될까)\s*[.!~]*\s*$/,
];
/**
 * Negations and quotes never act: "Don't move now", "옮기지 마", "안 옮겨도 돼", or a sentence quoting "move now" are
 * answered by Kit. Only plain instructions open a meeting or change the tier.
 */
const NOT_AN_ORDER = [
  /\b(don'?t|do not|never|not|no|stop|cancel|without|wait)\b/i,
  /(지\s*마|지\s*말|말아|말고|하지\s*않|안\s*(옮|내|올|해|돼|바꿔)|못\s*옮|그만|멈춰|취소|기다려)/,
  /["“”「」『』]/,
];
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

const WORDS: Record<string, Tier> = { zero: 0, one: 1, two: 2, three: 3 };
const TIER_PATTERNS = [
  /\btier\s*([0-3]|zero|one|two|three)\b/i,
  /\bto\s+([0-3]|zero|one|two|three)\b/i,
  /([0-3])\s*(?:단계|티어)/,
  /(?:단계|티어)\s*([0-3])/,
  /([0-3])\s*(?:으로|로)/,
];

/** The tier the owner named; `undefined` when they wrote a number that is not a tier (so nothing is changed). */
function targetTier(text: string): Tier | null | undefined {
  for (const re of TIER_PATTERNS) {
    const word = text.match(re)?.[1]?.toLowerCase();
    if (word === undefined) continue;
    const n = WORDS[word] ?? Number(word);
    return isTier(n) ? n : undefined;
  }
  return /\d/.test(text) ? undefined : null;
}

export function routeMessage(text: string): ChatRoute {
  if (QUESTION.some((re) => re.test(text)) || NOT_AN_ORDER.some((re) => re.test(text))) return { kind: "question" };
  for (const [kind, patterns] of [
    ["lower-tier", LOWER],
    ["raise-tier", RAISE],
  ] as const) {
    if (!patterns.some((re) => re.test(text))) continue;
    const toTier = targetTier(text);
    // A number we could not read as a tier is answered as a question rather than guessed.
    return toTier === undefined ? { kind: "question" } : { kind, toTier };
  }
  if (ACT.some((re) => re.test(text))) return { kind: "action" };
  return { kind: "question" };
}
