import { clampHalfWidth, MAX_HALF_WIDTH, MIN_HALF_WIDTH, RANGE_PRESETS, type RangeMode } from "./range.ts";

/**
 * Reads a chat line like "a bit narrower", "go wide" or "±2%" while the range card is open.
 * Fixed rules, no model: the vault does not exist yet, so there is no council to ask (ported from the Ethereum app).
 */
export type RangeIntent =
  /** A named preset ("go wide", "balanced", "10%"): centred on the current price. */
  | { kind: "preset"; mode: Exclude<RangeMode, "custom">; halfWidth: number }
  /** An explicit width ("±2%"): centred on the current price. */
  | { kind: "width"; halfWidth: number }
  /** "narrower" / "wider": the new half-width around the range's own centre (a custom range keeps its centre). */
  | { kind: "resize"; halfWidth: number }
  /**
   * Already as narrow (or wide) as a range can be, or `asked` an explicit width past that edge ("±0.3%", "±80%"): the
   * range stays as it is and Lumen says where the edge is.
   */
  | { kind: "limit"; edge: "min" | "max"; asked?: number }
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

const round4 = (w: number) => Math.round(w * 10000) / 10000;

/** Range edges are rounded to the pool's price decimals, so a width read back from them can be off by this much. */
const SAME_WIDTH = 0.002;

function asIntent(halfWidth: number): RangeIntent {
  const w = round4(clampHalfWidth(halfWidth));
  for (const mode of ["wide", "balanced", "narrow"] as const) {
    if (RANGE_PRESETS[mode].halfWidth === w) return presetIntent(mode);
  }
  return { kind: "width", halfWidth: w };
}

function resize(current: number, next: number, dir: -1 | 1): RangeIntent {
  if (dir < 0 && current < MIN_HALF_WIDTH + SAME_WIDTH / 2) return { kind: "limit", edge: "min" };
  if (dir > 0 && current > MAX_HALF_WIDTH - SAME_WIDTH / 2) return { kind: "limit", edge: "max" };
  return { kind: "resize", halfWidth: round4(clampHalfWidth(next)) };
}

/** Next preset half-width in the given direction, or one small step past the end of the ladder. */
function stepLadder(current: number, dir: -1 | 1): number {
  if (dir < 0) {
    const next = [...LADDER].reverse().find((w) => w < current - SAME_WIDTH);
    return next ?? current - SMALL_STEP;
  }
  const next = LADDER.find((w) => w > current + SAME_WIDTH);
  return next ?? current + RANGE_PRESETS.balanced.halfWidth;
}

/** `currentHalfWidth` is the range's half-width relative to its own centre (for a preset, the preset's width). */
export function parseRangeIntent(text: string, currentHalfWidth: number): RangeIntent {
  const t = text.trim();
  if (!t) return { kind: "none" };

  const pct = re.percent.exec(t);
  if (pct?.[1]) {
    const asked = Number(pct[1]) / 100;
    if (asked < MIN_HALF_WIDTH - 1e-9) return { kind: "limit", edge: "min", asked };
    if (asked > MAX_HALF_WIDTH + 1e-9) return { kind: "limit", edge: "max", asked };
    return asIntent(asked);
  }

  const small = re.aBit.test(t);
  if (re.narrower.test(t)) {
    return resize(currentHalfWidth, small ? currentHalfWidth - SMALL_STEP : stepLadder(currentHalfWidth, -1), -1);
  }
  if (re.wider.test(t)) {
    return resize(currentHalfWidth, small ? currentHalfWidth + SMALL_STEP : stepLadder(currentHalfWidth, 1), 1);
  }
  if (re.narrowWord.test(t)) return presetIntent("narrow");
  if (re.wideWord.test(t)) return presetIntent("wide");
  if (re.balanced.test(t)) return presetIntent("balanced");
  return { kind: "none" };
}
