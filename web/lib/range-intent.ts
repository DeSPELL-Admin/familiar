import { clampHalfWidth, RANGE_PRESETS, type RangeMode } from "./range.ts";

/**
 * Reads a chat line like "a bit narrower", "go wide" or "±2%" while the range card is open.
 * Fixed rules for now; when the agent council (DES-819) is wired in, it gets the line first and this stays the fallback.
 */
export type RangeIntent =
  | { kind: "preset"; mode: Exclude<RangeMode, "custom">; halfWidth: number }
  | { kind: "width"; halfWidth: number }
  | { kind: "none" };

const SMALL_STEP = 0.01;

const LADDER = [RANGE_PRESETS.narrow.halfWidth, RANGE_PRESETS.balanced.halfWidth, RANGE_PRESETS.wide.halfWidth];

const re = {
  percent: /(?:±|\+-|\+\/-)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent|퍼센트|프로)/i,
  narrower: /narrower|tighter|smaller|좁게|좁혀|좁은|촘촘/i,
  wider: /wider|looser|bigger|넓게|넓혀|넓은/i,
  narrowWord: /\b(narrow|tight)\b/i,
  wideWord: /\b(wide|loose)\b/i,
  balanced: /balanced|default|normal|middle|보통|기본|중간/i,
  aBit: /\b(a\s+bit|a\s+little|slightly|little|bit)\b|조금|좀|살짝|약간/i,
};

function presetIntent(mode: Exclude<RangeMode, "custom">): RangeIntent {
  return { kind: "preset", mode, halfWidth: RANGE_PRESETS[mode].halfWidth };
}

function asIntent(halfWidth: number): RangeIntent {
  const w = Math.round(clampHalfWidth(halfWidth) * 10000) / 10000;
  for (const mode of ["wide", "balanced", "narrow"] as const) {
    if (RANGE_PRESETS[mode].halfWidth === w) return presetIntent(mode);
  }
  return { kind: "width", halfWidth: w };
}

/** Range edges are rounded to the pool's price decimals, so a preset read back from them can be off by this much. */
const SAME_WIDTH = 0.002;

/** Next preset half-width in the given direction, or one small step past the end of the ladder. */
function stepLadder(current: number, dir: -1 | 1): number {
  if (dir < 0) {
    const next = [...LADDER].reverse().find((w) => w < current - SAME_WIDTH);
    return next ?? Math.max(SMALL_STEP, current - SMALL_STEP);
  }
  const next = LADDER.find((w) => w > current + SAME_WIDTH);
  return next ?? current + RANGE_PRESETS.balanced.halfWidth;
}

export function parseRangeIntent(text: string, currentHalfWidth: number): RangeIntent {
  const t = text.trim();
  if (!t) return { kind: "none" };

  const pct = re.percent.exec(t);
  if (pct?.[1]) return asIntent(Number(pct[1]) / 100);

  const small = re.aBit.test(t);
  if (re.narrower.test(t)) {
    return asIntent(small ? Math.max(SMALL_STEP, currentHalfWidth - SMALL_STEP) : stepLadder(currentHalfWidth, -1));
  }
  if (re.wider.test(t)) {
    return asIntent(small ? currentHalfWidth + SMALL_STEP : stepLadder(currentHalfWidth, 1));
  }
  if (re.narrowWord.test(t)) return presetIntent("narrow");
  if (re.wideWord.test(t)) return presetIntent("wide");
  if (re.balanced.test(t)) return presetIntent("balanced");
  return { kind: "none" };
}
