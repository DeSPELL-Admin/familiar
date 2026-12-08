import { CoinGeckoShapeError } from "./client.ts";

/** Small readers for third-party JSON: each throws a CoinGeckoShapeError naming the field it could not read. */

export type Obj = Record<string, unknown>;

export function obj(value: unknown, what: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CoinGeckoShapeError(`${what}: expected an object`);
  }
  return value as Obj;
}

export function arr(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new CoinGeckoShapeError(`${what}: expected an array`);
  return value;
}

export function str(value: unknown, what: string): string {
  if (typeof value !== "string") throw new CoinGeckoShapeError(`${what}: expected a string`);
  return value;
}

export function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A finite number from a number or a numeric string (CoinGecko sends most amounts as strings). */
export function num(value: unknown, what: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new CoinGeckoShapeError(`${what}: expected a number`);
  return n;
}

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** ISO time from unix seconds. */
export function isoFromSec(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

/** CoinGecko's range endpoints take YYYY-MM-DDTHH:MM (UTC). */
export function minuteIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A Solana address checked as base58 (32-44 characters), safe to put in a URL path. */
export function solanaAddress(value: string, what: string): string {
  if (!BASE58_ADDRESS.test(value)) throw new RangeError(`${what}: not a Solana address`);
  return value;
}

/** A URL path segment: network ids and the like, encoded. */
export function segment(value: string): string {
  return encodeURIComponent(value);
}
