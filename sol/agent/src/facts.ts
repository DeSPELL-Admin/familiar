/**
 * The facts table. Tools produce numbers; agents only cite them as `{F3}`. An answer that writes a digit itself, or
 * cites an id the table does not have, is rejected: the council asks once more, then falls back to its rules for that
 * agent.
 */
import type { Fact, FactUnit, Source, Stamp, ToolName } from "./types.ts";

export class FactTable {
  readonly facts: Fact[] = [];
  readonly #stamps = new Map<ToolName, Stamp>();
  /** The vault's base token (DES-991): what a "sol" amount is counted in ("JUP" in a JUP/USDC vault). */
  readonly #base: string;

  constructor(base = "SOL") {
    this.#base = base;
  }

  /** Records who answered a tool and when; every fact from that tool carries it. */
  stamp(tool: ToolName, stamp: Stamp): void {
    this.#stamps.set(tool, { provider: stamp.provider, fetchedAt: stamp.fetchedAt });
  }

  add(
    label: string,
    value: number,
    unit: FactUnit,
    tool: ToolName,
    source: Source,
    options: { forced?: true } = {},
  ): string {
    if (!Number.isFinite(value)) throw new Error(`fact "${label}" from ${tool} is not a finite number`);
    const stamp = this.#stamps.get(tool);
    if (!stamp) throw new Error(`fact "${label}": no stamp for ${tool}`);
    const id = `F${this.facts.length + 1}`;
    this.facts.push({
      id,
      label,
      value,
      unit,
      tool,
      source,
      ...stamp,
      ...(unit === "sol" && this.#base !== "SOL" ? { token: this.#base } : {}),
      ...(options.forced ? { forced: true } : {}),
    });
    return id;
  }

  get(id: string): Fact {
    const fact = this.facts.find((f) => f.id === id);
    if (!fact) throw new Error(`no fact ${id}`);
    return fact;
  }

  value(id: string): number {
    return this.get(id).value;
  }

  /** The table as the prompt shows it. */
  render(ids?: readonly string[]): string {
    const rows = ids ? this.facts.filter((f) => ids.includes(f.id)) : this.facts;
    return [
      "Facts (cite as {ID}):",
      ...rows.map((f) => `${f.id}\t${f.label} = ${format(f.value, f.unit, f.token)}\t[${f.tool}]`),
    ].join("\n");
  }
}

export function format(value: number, unit: FactUnit, token = "SOL"): string {
  switch (unit) {
    case "usd":
      return usdText(value);
    case "price":
      // Under $1 (JUP) two places would hide a 2% gap: 0.2008 and 0.2045 both read 0.20.
      return signed(value.toFixed(Math.abs(value) < 1 ? 4 : 2));
    case "ratio":
      return `${signed(trim((value * 100).toFixed(Math.abs(value) < 0.001 ? 4 : 2)))}%`;
    case "sol":
      return `${signed(trim(value.toFixed(4)))} ${token}`;
    case "count":
      return signed(String(Math.round(value)));
    case "minutes":
      return `${signed(trim(value.toFixed(1)))} min`;
    case "days":
      return `${signed(trim(value.toFixed(1)))} days`;
    case "multiple":
      return `${signed(trim(value.toFixed(2)))}×`;
  }
}

/**
 * Dollars: from $1 to the cent; under $1 to two significant digits, never fewer than two decimals ("$0.019", "$0.10",
 * "$0.0044", "−$0.001"), so amounts a meeting weighs against each other (fees vs. LVR, a gain vs. its bar) don't
 * round to the same text (DES-1028, DES-1032). Under a millionth of a dollar it says so instead.
 */
function usdText(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (abs !== 0 && abs < 0.000_001) return value < 0 ? "a loss under $0.000001" : "under $0.000001";
  if (abs !== 0 && abs < 1) {
    // The same rounding as dollars below (toLocaleString, not toFixed), so a value on a half rounds the same way.
    const digits = Math.max(2, 1 - Math.floor(Math.log10(abs)));
    const text = abs.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    // Past two decimals, trailing zeros go ("0.0010" → "0.001"); a value that rounds up to $1 reads as dollars below.
    if (Number(text) < 1) return `${sign}$${text.replace(/(\.\d\d\d*?)0+$/, "$1")}`;
  }
  return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A real minus sign, as the dollars and the screen write it ("−0.0006%", not "-0.0006%"); a value that rounds to zero
 * at its shown places has no sign at all ("0%", not "-0%").
 */
function signed(text: string): string {
  return text.startsWith("-") ? (Number(text) === 0 ? text.slice(1) : `−${text.slice(1)}`) : text;
}

function trim(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

const CITATION = /\{(F\d+)\}/g;

/**
 * The time windows a label names: "24 h" in "Hold: fees, 24 h", "1h" in "Center on 1h TWAP", "8-hour" in
 * "Funding vs its 8-hour average", "7-day" in "Funding vs its 7-day average".
 */
const LABEL_WINDOW = /(?<![\d.])(\d+)(?:\s?h\b|-hour\b|-day\b)/g;
const HOURS = "h|hr|hrs|hour|hours";
const DAYS = "d|day|days";

/**
 * Drops the time windows that the labels of the facts a statement cites name ("the 24-hour fees {F7}"): a fact's name,
 * not a value, so an agent that repeats it has not written a number. Only the cited facts' windows count, so a window
 * with no fact behind it ("within 24 hours") still fails, as does any other digit (DES-991: Lumen wrote "24-hour" next
 * to the fact "Hold: fees, 24 h" and the whole turn fell back to the rules).
 */
function withoutWindows(text: string, cited: readonly Fact[]): string {
  const windows = new Set<string>();
  for (const fact of cited) {
    for (const m of fact.label.matchAll(LABEL_WINDOW)) {
      const units = m[0].endsWith("day") ? DAYS : HOURS;
      windows.add(`${m[1]}[- ]?(?:${units})`);
    }
  }
  if (windows.size === 0) return text;
  return text.replace(new RegExp(`\\b(?:${[...windows].join("|")})\\b`, "gi"), "");
}

export type StatementCheck = { ok: true; text: string } | { ok: false; error: string };

/** Checks an agent's statement and fills its citations with the formatted values. */
/** Why a statement with a digit joined to a citation is refused: it says what to change (a retry shows it). */
export const CITATION_JOINED = "statement joins a digit to a citation: put a space between them";

export function fillStatement(template: string, table: FactTable): StatementCheck {
  if (typeof template !== "string" || template.trim() === "") return { ok: false, error: "empty statement" };
  if (template.length > 600) return { ok: false, error: "statement longer than 600 characters" };
  const cited = [...template.matchAll(CITATION)].flatMap((m) => table.facts.filter((f) => f.id === m[1]));
  // The citations come out first, as they are filled; the rest is checked as plain text: a full-width brace is no
  // citation, a full-width or any other script's digit is a digit, and a non-breaking hyphen or space joins a window
  // as an ASCII one does ("24‑hour", "24 h"). A citation leaves a space, so digits around it never join ("2{F7}4 h").
  const plain = template
    .replace(CITATION, " ")
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2007\u2009\u202f]/g, " ");
  // A digit against a citation reads as part of its value once filled ("{F1}24 hours" → "$1.6324 hours"), also across
  // anything but a space ("{F1}.24", "{F1}/24", "3,{F1}").
  if (/\p{Nd}[^\s{}]*\{F\d+\}|\{F\d+\}[^\s{}]*\p{Nd}/u.test(template.normalize("NFKC"))) {
    return { ok: false, error: CITATION_JOINED };
  }
  const bare = withoutWindows(plain.replace(/Tier \d/g, ""), cited);
  if (/\p{Nd}/u.test(bare)) return { ok: false, error: "statement writes a digit itself" };
  let text = "";
  let at = 0;
  for (const m of template.matchAll(CITATION)) {
    const fact = table.facts.find((f) => f.id === m[1]);
    if (!fact) return { ok: false, error: `statement cites ${m[1]}, which is not in the facts table` };
    // A cut said in words takes the size, not a second minus: "lowers the swing by {F28}" with −45.54% reads "by 45.54%".
    // Only for a change amount ("Swing change with the hedge, 24 h"): a gain, a gap to holding or a cost keeps its sign
    // in any sentence, so a loss never reads as a gain (DES-1050 review).
    const cut = fact.value < 0 && CHANGE_LABEL.test(fact.label) && saysCut(template.slice(0, m.index));
    const value = format(cut ? -fact.value : fact.value, fact.unit, fact.token);
    text += template.slice(at, m.index);
    // A "$" written in front of a dollar value is already in it ("${F1}" would read "$$1.24", or "$under $0.000001").
    if (fact.unit === "usd" && text.endsWith("$")) text = text.slice(0, -1);
    text += value;
    at = m.index + m[0].length;
    // A unit written after a value that carries it is dropped ("{F29} SOL" would read "0.0569 SOL SOL").
    const repeated = template.slice(at).match(repeatedUnit(fact));
    if (repeated) at += repeated[0].length;
  }
  return { ok: true, text: text + template.slice(at) };
}

/** Facts that measure how much something moved ("Swing change with the hedge, 24 h", "Open interest change, 1 h"). */
const CHANGE_LABEL = /\bchange\b/i;

/** Words that say a number goes down ("lowers the 24 h swing by", "cut by"). */
const CUT_WORD =
  /\b(?:lower(?:s|ed|ing)?|cut(?:s|ting)?|reduc(?:e|es|ed|ing)|drop(?:s|ped|ping)?|fall(?:s|ing)?|fell|shrink(?:s|ing)?|shrank|decreas(?:e|es|ed|ing)|trim(?:s|med|ming)?|declin(?:e|es|ed|ing))\b/gi;
const HEDGE = "(?:(?:about|around|roughly|nearly|almost|some|just|only)\\s+)?";
const BY_END = new RegExp(`\\bby\\s+${HEDGE}$`, "i");
/** Such a noun with "of" right before the value ("the swing cut of {F28}"). */
const CUT_OF = new RegExp(`\\b(?:cut|drop|fall|reduction|decrease|decline)\\s+of\\s+${HEDGE}$`, "i");
/**
 * Words that end the cut's own phrase: another verb or a link to another clause, so "lowers risk and beats holding by"
 * or "the lower bound moves by" measure something else, and a negative there stays a loss (DES-1050 review).
 */
const NOT_THE_CUT = new Set(
  (
    "and but so or then while yet because though although which that as than is are was were be been being has have had " +
    "would will can could should may might stays stay remains moves move moved changes change changed rises rise rose " +
    "grows grow grew raises raise raised gains gain gained beats beat leads lead ahead behind trails trail beyond above " +
    "below over under more less increases increase increased wins win won exceeds exceed exceeded tops top topped " +
    "outperforms outperform improves improve improved lifts lift lifted widens widen widened adds add added pays pay paid"
  ).split(" "),
);
/** At most this many words between the cut word and "by": "lowers the 24 h swing by" has four. */
const CUT_GAP_WORDS = 5;

/** Whether the words before a value say it is the size of a cut, so it shows without its minus. */
function saysCut(before: string): boolean {
  if (CUT_OF.test(before)) return true;
  const by = before.match(BY_END);
  if (!by || by.index === undefined) return false;
  const head = before.slice(0, by.index);
  const cut = [...head.matchAll(CUT_WORD)].at(-1);
  if (!cut || cut.index === undefined) return false;
  const gap = head.slice(cut.index + cut[0].length);
  // Punctuation ends the phrase ("After the tier cut, the vault is ahead of holding by").
  if (/[^\p{L}\p{N}\s'’-]/u.test(gap)) return false;
  const words = gap.trim().split(/\s+/).filter(Boolean);
  return words.length <= CUT_GAP_WORDS && !words.some((w) => NOT_THE_CUT.has(w.toLowerCase()));
}

/** What a statement may write after a value that already ends in that unit: the unit again, or its other spellings. */
function repeatedUnit(fact: Fact): RegExp {
  const words: Record<FactUnit, string> = {
    usd: "\\s+(?:USD|dollars?)\\b",
    price: "(?!)",
    ratio: "\\s*(?:%|percent\\b)",
    sol: `\\s+${(fact.token ?? "SOL").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
    count: "(?!)",
    minutes: "\\s+(?:min|mins|minutes?)\\b",
    days: "\\s+days?\\b",
    multiple: "\\s*(?:×|times\\b)",
  };
  return new RegExp(`^${words[fact.unit]}`, "iu");
}
