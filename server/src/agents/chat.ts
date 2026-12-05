/**
 * Sorting the owner's chat messages. Questions go to Kit alone; a request to act ("move now") opens a meeting;
 * tier changes never open a meeting: lowering goes straight to the scorer, raising becomes a signature request.
 * A wish about the vault's goal ("Be careful this week", "Stack HBAR") becomes a goal the owner confirms on a card
 * (DES-931); it is never applied from the line.
 *
 * Only a whole message that is a plain instruction acts. "Move now." acts; "I might move now.", "Don't move now.",
 * "We should move now" or a sentence quoting "move now" are answered by Kit and change nothing.
 */
import type { Tier } from "@familiar/shared";

export type ChatRoute =
  | { kind: "question" }
  | { kind: "action" }
  | { kind: "lower-tier"; toTier: Tier | null }
  | { kind: "raise-tier"; toTier: Tier | null }
  /**
   * A wish to be more careful (a tighter loss limit, calm pace) and/or to end with one token: `stack` the chain's own
   * token (HBAR, ETH), or `keep` dollars. Which pool side that is depends on the chain (`ChatTurnsOptions.stackToken`).
   */
  | { kind: "goal"; careful: boolean; end: "stack" | "keep" | null; named: "HBAR" | "ETH" | null };

/**
 * Questions are recognised first, so asking about the tier ("Why did my tier go down?", "티어를 낮추면 어떻게 돼") or
 * about a move ("왜 옮겨") never changes anything. Polite requests phrased as questions ("Can you lower my tier?") are
 * answered, not acted on; the owner can then say it as an instruction.
 */
const QUESTION = [
  /\?\s*$/,
  /^\s*(why|what|how|when|where|which|who|whose|should|shall|can|could|would|will|is|are|am|was|were|do|does|did|may|might|has|have)\b/i,
  /(왜|뭐|뭘|무엇|무슨|어떻게|어때|언제|얼마|어디|몇)/,
  /(까|나요|니|냐|는지|도 ?돼|도 ?되나|도 ?될까)\s*[.!~]*\s*$/,
];
/** Negations and quotes never act, even when the rest reads like an instruction ("move now, don't wait"). */
const NOT_AN_ORDER = [
  /\b(don'?t|do not|never|not|no|stop|cancel|without|wait)\b/i,
  /(지\s*마|지\s*말|말아|말고|하지\s*않|안\s*(옮|내|올|해|돼|바꿔)|못\s*옮|그만|멈춰|취소|기다려)/,
  /["“”「」『』]/,
];

const END = String.raw`\s*[.!~]*\s*$`;
const TIER_WORD = "(?<n>[0-3]|zero|one|two|three)";
const KO_PLEASE = String.raw`(?:\s*(?:줘|주세요|주라|라))?`;

/** Whole-message instructions. Anything else is a question. */
const ACT = [
  new RegExp(
    String.raw`^(?:please\s+)?(?:move|rebalance|re-?center)(?:\s+(?:it|the\s+range|my\s+range|the\s+position|my\s+position))?(?:\s+(?:now|right\s+now|immediately))?(?:\s+please)?${END}`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:(?:지금|당장|바로)\s*)?(?:(?:구간|범위|포지션)(?:을|를)?\s*)?(?:옮겨|이동해|재조정해|리밸런싱해)${KO_PLEASE}${END}`,
  ),
];

function tierPatterns(en: string, enDirection: string, ko: string): RegExp[] {
  return [
    new RegExp(
      String.raw`^(?:please\s+)?(?:${en})\s+(?:my\s+|the\s+)?tier(?:\s+(?:${enDirection}\s+)?to\s+(?:tier\s+)?${TIER_WORD})?(?:\s+please)?${END}`,
      "i",
    ),
    // "단계 내려", "티어를 0으로 내려", "1단계로 내려 줘": the word 단계/티어 must be there.
    new RegExp(
      String.raw`^(?=.*(?:단계|티어))(?:(?:단계|티어)(?:를|을)?\s*)?(?:(?<n>[0-3])\s*(?:단계|티어)?\s*(?:으로|로)\s*)?(?:${ko})${KO_PLEASE}${END}`,
    ),
  ];
}
const LOWER = tierPatterns("lower|reduce|decrease|drop", "down", "내려|낮춰");
const RAISE = tierPatterns("raise|increase|bump", "up", "올려|높여");

/**
 * A goal wish is a line said as a wish or an instruction: it opens like one ("Be careful", "Stack HBAR", "I'd rather
 * keep dollars") or, in Korean, ends like one ("조심해 줘", "HBAR 모아"). A remark that only mentions the words ("The
 * market looks calm today.", "I hold ETH.") is a question Kit answers.
 */
const WISH = [
  /^(?:(?:ok(?:ay)?|so|then|and),?\s+)?(?:please\s+)?(?:be|play|stay|go|move|make|keep|stack|accumulate|hold|end|slow|take|let'?s|i(?:'d| would) (?:rather|like|prefer)|i want|i prefer)\b/i,
  /(?:해|해라|해요|줘|주세요|주라|하자|가자|모아|쌓아|남겨|지켜|늘려|유지)\s*[.!~]*\s*$/,
];
/**
 * What a wish asks for, anywhere in the line. Only the careful direction is read: nothing here loosens a goal, so
 * "be bolder" is a question Kit answers.
 */
const CAREFUL = [
  /\b(?:careful|cautious|carefully|cautiously|safer|safe side|play it safe|calm(?:er)?|slow(?:er)? down|move less|fewer moves|less risk|lower risk|less risky|conservative)\b/i,
  /(조심|신중|안전하게|천천히|덜\s*움직|보수적)/,
];
/** A wish the other way ("less careful", "be bolder"): never read as careful, so the line is a question Kit answers. */
const LOOSER = [
  /\b(?:less|not so|not as|too|over-?)\s*(?:[a-z]+ly\s+)?(?:careful|cautious|conservative|calm|safe|slow)/i,
  /\b(?:aggressive|bolder|braver|riskier|more risk|faster|loosen)\b/i,
  /(?:덜\s*(?:조심|신중|보수|안전|천천)|공격적|과감)/,
];
const END_STACK = [
  /\b(?:stack|keep|accumulate|hold|end (?:up )?(?:with|in)|more)\s+(?:my\s+|the\s+)?(?<t>hbar|eth)\b/i,
  /(?<t>hbar|eth)\s*(?:을|를)?\s*(?:모아|쌓아|늘려|남겨)/i,
];
const END_KEEP = [
  /\b(?:keep|stay in|end (?:up )?(?:with|in)|more|hold)\s+(?:my\s+|the\s+)?(?:dollars?|usdc|usd|stables?|stablecoins?)\b/i,
  /(?:달러|usdc|USDC)\s*(?:로|을|를)?\s*(?:모아|쌓아|남겨|지켜|유지)/i,
];

const WORDS: Record<string, Tier> = { "0": 0, "1": 1, "2": 2, "3": 3, zero: 0, one: 1, two: 2, three: 3 };

/** Full-width forms and curly apostrophes as plain text, so "Don’t" and "？" read like "Don't" and "?". */
function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function matchTier(text: string, patterns: RegExp[]): { toTier: Tier | null } | null {
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const word = m.groups?.n?.toLowerCase();
    return { toTier: word === undefined ? null : (WORDS[word] ?? null) };
  }
  return null;
}

export function routeMessage(raw: string): ChatRoute {
  const text = normalize(raw);
  if (QUESTION.some((re) => re.test(text)) || NOT_AN_ORDER.some((re) => re.test(text))) return { kind: "question" };
  const lower = matchTier(text, LOWER);
  if (lower) return { kind: "lower-tier", ...lower };
  const raise = matchTier(text, RAISE);
  if (raise) return { kind: "raise-tier", ...raise };
  if (ACT.some((re) => re.test(text))) return { kind: "action" };
  if (!WISH.some((re) => re.test(text)) || LOOSER.some((re) => re.test(text))) return { kind: "question" };
  const careful = CAREFUL.some((re) => re.test(text));
  const stacked = END_STACK.map((re) => re.exec(text)?.groups?.t).find(Boolean);
  const keep = END_KEEP.some((re) => re.test(text));
  // Both at once is no clear wish: the end token stays as it is.
  const end = Boolean(stacked) === keep ? null : stacked ? "stack" : "keep";
  // The token the line names, so a chain can tell "Stack ETH" on Hedera is not about its own token.
  const named = end === "stack" && stacked ? (stacked.toUpperCase() as "HBAR" | "ETH") : null;
  if (careful || end) return { kind: "goal", careful, end, named };
  return { kind: "question" };
}
