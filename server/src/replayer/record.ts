import { readFileSync } from "node:fs";

/**
 * A recorded price path: one close per minute, oldest first, with no gaps.
 *
 * Stored as CSV so it stays diffable and out of the JSON formatter:
 *   # comment lines (source, pool, block range)
 *   minute,price
 *   1795714800,1601.93
 */
export interface PriceRecord {
  /** Unix seconds (UTC) of the first minute. */
  startMinute: number;
  /** One close per minute, quote per base (USD per ETH). */
  prices: number[];
  /** The `#` header lines, without the leading `# `. */
  notes: string[];
}

export const MINUTE_SECONDS = 60;

export function parseRecord(text: string): PriceRecord {
  const notes: string[] = [];
  const prices: number[] = [];
  let startMinute: number | undefined;
  let lineNumber = 0;
  for (const rawLine of text.split("\n")) {
    lineNumber++;
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      notes.push(line.replace(/^#\s?/, ""));
      continue;
    }
    if (line === "minute,price") continue;
    const [minuteText, priceText] = line.split(",");
    const minute = Number(minuteText);
    const price = Number(priceText);
    if (!Number.isInteger(minute) || !Number.isFinite(price) || price <= 0) {
      throw new Error(`price record line ${lineNumber} is not "minute,price": ${line}`);
    }
    if (startMinute === undefined) {
      startMinute = minute;
    } else if (minute !== startMinute + prices.length * MINUTE_SECONDS) {
      throw new Error(`price record line ${lineNumber}: minute ${minute} breaks the one-row-per-minute sequence`);
    }
    prices.push(price);
  }
  if (startMinute === undefined || prices.length < 2) throw new Error("price record has fewer than two rows");
  return { startMinute, prices, notes };
}

export function formatRecord(record: PriceRecord): string {
  const lines = record.notes.map((note) => `# ${note}`);
  lines.push("minute,price");
  record.prices.forEach((price, index) => {
    lines.push(`${record.startMinute + index * MINUTE_SECONDS},${roundPrice(price)}`);
  });
  return `${lines.join("\n")}\n`;
}

/** Six significant digits: enough for a pool price, small enough to keep the file light. */
export function roundPrice(price: number): number {
  return Number(price.toPrecision(6));
}

export function loadRecord(path: string | URL): PriceRecord {
  return parseRecord(readFileSync(path, "utf8"));
}

/**
 * Turns timestamped trade prices into one close per minute between `fromMinute` and `toMinute` (inclusive).
 * A minute with no trade repeats the previous close; minutes before the first trade use the first trade's price.
 */
export function bucketByMinute(
  trades: readonly { timestamp: number; price: number }[],
  fromMinute: number,
  toMinute: number,
): number[] {
  if (trades.length === 0) throw new Error("no trades to bucket");
  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp);
  const closes: number[] = [];
  let cursor = 0;
  let last = sorted[0]?.price ?? 0;
  for (let minute = fromMinute; minute <= toMinute; minute += MINUTE_SECONDS) {
    const end = minute + MINUTE_SECONDS;
    while (cursor < sorted.length && (sorted[cursor]?.timestamp ?? end) < end) {
      last = sorted[cursor]?.price ?? last;
      cursor++;
    }
    closes.push(last);
  }
  return closes;
}
