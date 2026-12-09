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
      return `${value < 0 ? "−" : ""}$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case "price":
      // Under $1 (JUP) two places would hide a 2% gap: 0.2008 and 0.2045 both read 0.20.
      return value.toFixed(Math.abs(value) < 1 ? 4 : 2);
    case "ratio":
      return `${trim((value * 100).toFixed(Math.abs(value) < 0.001 ? 4 : 2))}%`;
    case "sol":
      return `${trim(value.toFixed(4))} ${token}`;
    case "count":
      return String(Math.round(value));
    case "minutes":
      return `${trim(value.toFixed(1))} min`;
    case "days":
      return `${trim(value.toFixed(1))} days`;
    case "multiple":
      return `${trim(value.toFixed(2))}×`;
  }
}

function trim(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

const CITATION = /\{(F\d+)\}/g;

/** "24 h" in "Hold: fees, 24 h", "1h" in "Center on 1h TWAP": the time windows the table's own labels name. */
const LABEL_WINDOW = /\b(\d+)\s?h\b/g;

/**
 * Drops the time windows the table's labels name ("24-hour fees", "the 1 h change"): a fact's name, not a value, so
 * an agent that repeats it has not written a number. Any other digit still fails (DES-991: Lumen wrote "24-hour"
 * from "Hold: fees, 24 h" and the whole turn fell back to the rules).
 */
function withoutWindows(text: string, table: FactTable): string {
  const hours = new Set<string>();
  for (const fact of table.facts) for (const m of fact.label.matchAll(LABEL_WINDOW)) hours.add(m[1] as string);
  if (hours.size === 0) return text;
  const window = new RegExp(`\\b(?:${[...hours].join("|")})[- ]?(?:h|hr|hrs|hour|hours)\\b`, "gi");
  return text.replace(window, "");
}

export type StatementCheck = { ok: true; text: string } | { ok: false; error: string };

/** Checks an agent's statement and fills its citations with the formatted values. */
export function fillStatement(template: string, table: FactTable): StatementCheck {
  if (typeof template !== "string" || template.trim() === "") return { ok: false, error: "empty statement" };
  if (template.length > 600) return { ok: false, error: "statement longer than 600 characters" };
  const bare = withoutWindows(template.replace(CITATION, "").replace(/Tier \d/g, ""), table);
  if (/\d/.test(bare)) return { ok: false, error: "statement writes a digit itself" };
  let missing: string | null = null;
  const text = template.replace(CITATION, (_, id: string) => {
    const fact = table.facts.find((f) => f.id === id);
    if (!fact) {
      missing = id;
      return id;
    }
    return format(fact.value, fact.unit, fact.token);
  });
  if (missing) return { ok: false, error: `statement cites ${missing}, which is not in the facts table` };
  return { ok: true, text };
}
