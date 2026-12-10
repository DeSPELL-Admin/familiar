/**
 * Sorting the owner's chat lines (DES-1014, from the ETH version's server/src/agents/chat.ts). The ask route (965)
 * answers a question with Kit, opens a meeting for "move now", sends a lowered tier with the agent key, asks the owner
 * to sign a raised one, and shows a goal proposal on a card. Nothing here calls a model or sends anything.
 *
 * Only a whole line that is a plain instruction acts. "Move now." acts; "I might move now.", "Don't move now.", "We
 * should move now" or a line quoting "move now" are questions Kit answers, and change nothing.
 *
 * Unlike the ETH vault, each job has its own tier here, so a tier line names the job ("Raise the LP tier to 3", "헤지 단계
 * 내려").
 * Without one, `job` is null and the route asks which job the owner means.
 */
import type { Job, OwnerGoal, Tier } from "./types.ts";
import { GOAL_LIMITS } from "./types.ts";

export type ChatRoute =
  | { kind: "question" }
  /** "Move now": a meeting for this vault. */
  | { kind: "move" }
  /** A tier change. `toTier` null: one step. `job` null: the line named no job, so the route asks which. */
  | { kind: "lower" | "raise"; job: Job | null; toTier: Tier | null }
  /**
   * A wish to be more careful (a tighter loss limit, a calm pace) and/or to end with one token: `base` the pool's base
   * token (SOL, JUP), `usd` dollars. `named` is the token a "stack" line named, so a JUP vault can tell "Stack SOL" is
   * not about its pool.
   */
  | { kind: "goal"; careful: boolean; end: "base" | "usd" | null; named: BaseSymbol | null };

export type BaseSymbol = "SOL" | "JUP";
type GoalRoute = Extract<ChatRoute, { kind: "goal" }>;

/**
 * Questions are recognised first, so asking about a tier ("Why did my LP tier go down?", "헤지 티어를 내리면 어떻게 돼")
 * or a move ("왜 옮겨") never changes anything. Polite requests phrased as questions ("Can you raise my LP tier?") are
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

/** Each job's names in a line. LST covers staking, as the screen calls it. */
const JOB_NAMES: Record<Job, string> = {
  lp: String.raw`lp|range|liquidity|구간|범위|유동성`,
  rebalance: String.raw`rebalanc(?:e|ing)|리밸런스|리밸런싱|재조정`,
  hedge: String.raw`hedg(?:e|ing)|헤지|헷지`,
  lst: String.raw`lst|staking|stake|스테이킹|LST`,
};
const ANY_JOB = Object.values(JOB_NAMES).join("|");

/** Whole-line instructions to move (a meeting). Anything else that is not a tier or goal line is a question. */
const MOVE = [
  new RegExp(
    String.raw`^(?:please\s+)?(?:move|rebalance|re-?center)(?:\s+(?:it|the\s+range|my\s+range|the\s+position|my\s+position))?(?:\s+(?:now|right\s+now|immediately))?(?:,?\s+please)?${END}`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:(?:지금|당장|바로)\s*)?(?:(?:구간|범위|포지션)(?:을|를)?\s*)?(?:옮겨|이동해|재조정해|리밸런싱해)${KO_PLEASE}${END}`,
  ),
];

function tierPatterns(en: string, enDirection: string, ko: string): RegExp[] {
  const job = `(?<job>${ANY_JOB})`;
  return [
    // "raise my LP tier to 3", "lower the hedge tier", "raise the tier for LP to 2", "raise hedge to 2", "lower my tier".
    new RegExp(
      String.raw`^(?:please\s+)?(?:${en})\s+(?:my\s+|the\s+)?(?:${job}(?:'s)?\s*)?(?<word>tier)?(?:\s+(?:for|of)\s+(?:the\s+)?(?<job2>${ANY_JOB}))?(?:\s+(?:${enDirection}\s+)?to\s+(?:(?<word2>tier)\s+)?${TIER_WORD})?(?:,?\s+please)?${END}`,
      "i",
    ),
    // "LP 티어를 3으로 올려 줘", "헤지 단계 내려", "리밸런스를 1단계로 낮춰", "티어 올려". ("level" is not read: "reduce
    // the hedge level" may mean its size.)
    new RegExp(
      String.raw`^(?:${job}\s*(?:의|는|은|을|를)?\s*)?(?:(?<word>단계|티어)\s*(?:를|을)?\s*)?(?:(?<n>[0-3])\s*(?<word2>단계|티어)?\s*(?:으로|로)\s*)?(?:${ko})${KO_PLEASE}${END}`,
      "i",
    ),
  ];
}
const LOWER = tierPatterns("lower|reduce|decrease|drop", "down", "내려|낮춰");
const RAISE = tierPatterns("raise|increase|bump", "up", "올려|높여");

/**
 * A goal wish is a line said as a wish or an instruction: it opens like one ("Be careful", "Stack SOL", "I'd rather
 * keep dollars") or, in Korean, ends like one ("조심해 줘", "JUP 모아"). A remark that only mentions the words ("The
 * market looks calm today.", "I hold SOL.") is a question Kit answers.
 */
const WISH = [
  /^(?:(?:ok(?:ay)?|so|then|and),?\s+)?(?:please\s+)?(?:be|play|stay|go|move|make|keep|stack|accumulate|hold|end|slow|take|let'?s|i(?:'d| would) (?:rather|like|prefer)|i want|i prefer)\b/i,
  /(?:해|해라|해요|줘|주세요|주라|하자|가자|모아|모으기|모으자|쌓아|남겨|지켜|늘려|유지)\s*[.!~]*\s*$/,
];
/** What a wish asks for, anywhere in the line. Only the careful direction is read: nothing here loosens a goal. */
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
const TOKEN = String.raw`(?<t>sol|solana|jup|jupiter|솔라나|솔|주피터)`;
const END_STACK = [
  new RegExp(
    String.raw`\b(?:stack|keep|accumulate|hold|end (?:up )?(?:with|in)|more)\s+(?:my\s+|the\s+)?${TOKEN}\b`,
    "i",
  ),
  new RegExp(String.raw`${TOKEN}\s*(?:을|를|로)?\s*(?:모아|모으기|모으자|쌓아|늘려|남겨)`, "i"),
];
const END_KEEP = [
  /\b(?:keep|stay in|end (?:up )?(?:with|in)|more|hold)\s+(?:my\s+|the\s+)?(?:dollars?|usdc|usd|stables?|stablecoins?)\b/i,
  /(?:달러|usdc|USDC)\s*(?:로|을|를)?\s*(?:모아|모으기|쌓아|남겨|지켜|유지)/i,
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

function jobOf(name: string | undefined): Job | null {
  if (!name) return null;
  for (const [job, names] of Object.entries(JOB_NAMES) as [Job, string][]) {
    if (new RegExp(`^(?:${names})$`, "i").test(name)) return job;
  }
  return null;
}

/**
 * A tier line names the tier ("tier", "단계", "티어"). A raise may instead name a job and a target ("raise hedge to 2",
 * "헤지 3으로 올려"): it only asks for the owner's signature. A lower is sent with the agent key at once, so it must say
 * "tier": "Reduce hedge to 0" or "헤지 0으로 내려" may mean closing the hedge, and is a question. "Raise LP." or "LP
 * 올려" alone could mean adding liquidity, so it is a question too.
 */
function matchTier(
  text: string,
  patterns: RegExp[],
  needsWord: boolean,
): { job: Job | null; toTier: Tier | null } | null {
  for (const re of patterns) {
    const g = re.exec(text)?.groups;
    if (!g) continue;
    const named = g.job ?? g.job2;
    if (g.job && g.job2) return null;
    const word = g.word ?? g.word2;
    if (!word && (needsWord || !(named && g.n !== undefined))) return null;
    const n = g.n?.toLowerCase();
    return { job: jobOf(named), toTier: n === undefined ? null : (WORDS[n] ?? null) };
  }
  return null;
}

function symbolOf(token: string): BaseSymbol {
  return /^(?:jup|jupiter|주피터)$/i.test(token) ? "JUP" : "SOL";
}

export function routeMessage(raw: string): ChatRoute {
  const text = normalize(raw);
  if (QUESTION.some((re) => re.test(text)) || NOT_AN_ORDER.some((re) => re.test(text))) return { kind: "question" };
  const lower = matchTier(text, LOWER, true);
  // A target the direction cannot reach ("lower … to 3", "raise … to 0") is no clear instruction. The ask route still
  // compares the target with the job's current tier: a lower never goes up, a raise never down.
  if (lower) return lower.toTier === 3 ? { kind: "question" } : { kind: "lower", ...lower };
  const raise = matchTier(text, RAISE, false);
  if (raise) return raise.toTier === 0 ? { kind: "question" } : { kind: "raise", ...raise };
  if (MOVE.some((re) => re.test(text))) return { kind: "move" };
  if (!WISH.some((re) => re.test(text)) || LOOSER.some((re) => re.test(text))) return { kind: "question" };
  const careful = CAREFUL.some((re) => re.test(text));
  const stacked = END_STACK.map((re) => re.exec(text)?.groups?.t).find(Boolean);
  const keep = END_KEEP.some((re) => re.test(text));
  // Both at once is no clear wish: the end token stays as it is.
  const end = Boolean(stacked) === keep ? null : stacked ? "base" : "usd";
  const named = end === "base" && stacked ? symbolOf(stacked) : null;
  if (careful || end) return { kind: "goal", careful, end, named };
  return { kind: "question" };
}

// ------------------------------------------------------------------------------------------------- goal proposal

/** A goal as the card shows it: the loss limit, the pace and the end token (`OwnerGoal` without when it was saved). */
export type GoalChoice = Pick<OwnerGoal, "maxBehindHold" | "move" | "end">;

/** The agent's goal for a vault whose owner saved none: the adapter's −3%, normal pace, no end token. */
export const DEFAULT_GOAL: GoalChoice = { maxBehindHold: -0.03, move: "normal", end: "any" };

/** One step tighter than `limit` (−5% → −3% → −1%; the tightest stays). */
function tighter(limit: GoalChoice["maxBehindHold"]): GoalChoice["maxBehindHold"] {
  const ordered = [...GOAL_LIMITS].sort((a, b) => b - a); // −1%, −3%, −5%
  const i = ordered.indexOf(limit);
  return ordered[Math.max(0, i - 1)] ?? limit;
}

/** Whether `next` is looser than `previous` anywhere: a wider loss limit or a busier pace. The end token is a choice. */
export function goalLoosens(previous: GoalChoice, next: GoalChoice): boolean {
  return next.maxBehindHold < previous.maxBehindHold || (previous.move === "calm" && next.move !== "calm");
}

/**
 * The goal a goal line asks for, for the owner to apply from the card (POST /vaults/:v/goal): "careful" tightens the
 * loss limit one step and makes the pace calm; an end token replaces the current one. The rest stays. `none` (one
 * English sentence for the answer) when there is nothing to propose.
 *
 * `base` is the vault's base token: "Stack JUP" on a SOL vault names a token its pool does not hold, so that end token
 * is not read; with "careful" in the same line the rest is still proposed, and `note` (one English sentence) says why
 * the end token did not change.
 */
export function proposeGoal(
  previous: GoalChoice | null,
  route: GoalRoute,
  base: BaseSymbol,
): { proposal: GoalChoice; previous: GoalChoice | null; note?: string } | { none: string } {
  const current = previous ?? DEFAULT_GOAL;
  const foreign = route.named !== null && route.named !== base;
  const notInPool = `${route.named} is not in this vault's pool`;
  if (foreign && !route.careful) return { none: `${notInPool}, so nothing changed.` };
  const end = route.end === null || foreign ? current.end : route.end;
  const proposal: GoalChoice = {
    maxBehindHold: route.careful ? tighter(current.maxBehindHold) : current.maxBehindHold,
    move: route.careful ? "calm" : current.move,
    end,
  };
  if (
    proposal.maxBehindHold === current.maxBehindHold &&
    proposal.move === current.move &&
    proposal.end === current.end
  ) {
    return { none: "Your goal is already that, so there is nothing to change." };
  }
  // By construction a proposal only tightens; checked again so a later change cannot loosen a goal.
  if (goalLoosens(current, proposal)) throw new Error("a chat goal proposal must not loosen the goal");
  return foreign
    ? { proposal, previous, note: `${notInPool}, so the end token stays as it is.` }
    : { proposal, previous };
}
