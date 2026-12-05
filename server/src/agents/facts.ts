import type { AgentName, AgentStatement, Fact, FactUnit, SourcedNumber, ToolName } from "@familiar/shared";

/** Values at or beyond this are shown as infinite (e.g. expected exit time with zero volatility). */
const INFINITE = 1e12;

/**
 * Numbers produced by tools during one meeting (or one shared analysis). Each gets an id such as `F3`; agents cite that
 * id instead of writing the number, so every number in a statement can be traced to the tool call that produced it.
 */
export class FactBook {
  readonly prefix: string;
  readonly facts: Fact[] = [];
  #next = 1;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  add(label: string, value: number, unit: FactUnit, tool: ToolName, call: string): Fact {
    // NaN is a tool bug, not a number to show or decide on.
    if (Number.isNaN(value)) throw new Error(`${tool} produced no number for "${label}"`);
    const finite = Number.isFinite(value) ? value : value > 0 ? INFINITE : -INFINITE;
    const fact: Fact = { id: `${this.prefix}${this.#next++}`, label, value: finite, unit, tool, call };
    this.facts.push(fact);
    return fact;
  }

  get(id: string): Fact | undefined {
    return this.facts.find((f) => f.id === id);
  }
}

export function sourced(fact: Fact): SourcedNumber {
  return { value: fact.value, unit: fact.unit, fact: fact.id, tool: fact.tool };
}

export function formatValue(value: number, unit: FactUnit): string {
  if (Math.abs(value) >= INFINITE) return value > 0 ? "∞" : "-∞";
  switch (unit) {
    case "ratio":
      return `${(value * 100).toFixed(Math.abs(value) < 0.001 && value !== 0 ? 3 : 1)}%`;
    case "usd":
      return `${value < 0 ? "-" : ""}$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case "price":
      return Math.abs(value) >= 100
        ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : value.toPrecision(5);
    case "multiple":
      return `${value.toFixed(2)}×`;
    case "hours":
      return value >= 48 ? `${Number((value / 24).toFixed(1))} days` : `${Number(value.toFixed(1))}h`;
    case "seconds":
      return value >= 120 ? `${Math.round(value / 60)} min` : `${Math.round(value)} s`;
    case "ticks":
    case "count":
      return `${Math.round(value)}`;
  }
}

const REF = /\{([A-Z]\d+)\}/g;
/** A citation with the sign a model sometimes writes in front of it ("-{F3}"), which the value already carries. */
const SIGNED_REF = /([-\u2212+]?)\{([A-Z]\d+)\}/g;
/** Tier names are identifiers, not computed numbers, so "Tier 2" may be written directly. */
const ALLOWED_DIGITS = /\bTier [0-3]\b/g;

/** Problems with a statement template: raw numbers not cited from a fact, or citations of unknown facts. */
export function templateProblems(template: string, lookup: (id: string) => Fact | undefined): string[] {
  const problems: string[] = [];
  for (const match of template.matchAll(REF)) {
    const id = match[1] as string;
    if (!lookup(id)) problems.push(`unknown fact {${id}}`);
  }
  const stripped = template.replace(REF, " ").replace(ALLOWED_DIGITS, " ");
  const raw = stripped.match(/\d[\d.,]*/g);
  if (raw) problems.push(`numbers not taken from a fact: ${raw.join(", ")}`);
  return problems;
}

/** Fill in a checked template. Throws on problems; check with `templateProblems` first. */
export function renderStatement(
  agent: AgentName,
  model: string,
  template: string,
  lookup: (id: string) => Fact | undefined,
): AgentStatement {
  const problems = templateProblems(template, lookup);
  if (problems.length > 0) throw new Error(`statement has problems: ${problems.join("; ")}`);
  const citations: SourcedNumber[] = [];
  const fill = (annotate: boolean) =>
    template.replace(SIGNED_REF, (_: string, sign: string, id: string, at: number) => {
      const fact = lookup(id) as Fact;
      if (!annotate) citations.push(sourced(fact));
      // A negative value prints its own minus, so a sign written before it would show "--$61.90". A hyphen right after
      // a word or another citation ("{F1}-{F2}") separates a range and stays.
      const before = at > 0 ? template.charAt(at - 1) : "";
      const isSign = sign !== "" && !/[\w}%)$]/.test(before);
      const shown = (fact.value < 0 && isSign ? "" : sign) + formatValue(fact.value, fact.unit);
      return annotate ? `${shown} [${fact.tool}]` : shown;
    });
  const text = fill(false);
  return { agent, model, template, text, annotated: fill(true), citations };
}
