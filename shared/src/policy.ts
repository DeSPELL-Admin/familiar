/**
 * Tier ladder and presets (docs/plan.md "Tier ladder", "Presets").
 *
 * These are the defaults the contracts are deployed with. At run time the server reads the live values from the vault
 * contract (the owner can change the tier at any time), so treat this table as the starting point, not the truth.
 */

export const TIER_IDS = [0, 1, 2, 3] as const;
export type Tier = (typeof TIER_IDS)[number];

export interface TierPolicy {
  id: Tier;
  /** UI name, from the vault-creation design. */
  name: "Ask me every time" | "Small moves" | "Medium moves" | "Big moves";
  /**
   * Largest share of the vault the agents may move alone: the rebalancing swap a range move needs, divided by the
   * vault value (DES-816). 0 means every move needs the owner's signature.
   */
  share: number;
  /** Largest range shift per move, in multiples of the range width. null: no solo moves. */
  maxShift: number | null;
  /** Wait after a move before the next solo move, in minutes. null: no solo moves. */
  cooldownMin: number | null;
}

export const TIERS: readonly TierPolicy[] = [
  { id: 0, name: "Ask me every time", share: 0, maxShift: null, cooldownMin: null },
  { id: 1, name: "Small moves", share: 0.1, maxShift: 1, cooldownMin: 30 },
  { id: 2, name: "Medium moves", share: 0.25, maxShift: 2, cooldownMin: 15 },
  { id: 3, name: "Big moves", share: 0.5, maxShift: 4, cooldownMin: 5 },
];

/**
 * A preset is named by the highest tier the record can reach on its own (the owner can still set any tier directly),
 * plus how eagerly the agents wake up.
 */
export type PresetId = Tier;

export interface Preset extends TierPolicy {
  /** Wake the agents when the price is within this fraction of a range edge (0.01 = 1%). */
  wakeDistance: number;
  /**
   * Minutes between the wake log's notes that a quiet vault held by rule (no meeting, no model, no HCS). Nothing wakes
   * the agents on a timer (DES-828).
   */
  ruleCheckMin: number;
}

export const PRESETS: readonly Preset[] = [
  { ...tierPolicy(0), wakeDistance: 0.02, ruleCheckMin: 60 },
  { ...tierPolicy(1), wakeDistance: 0.015, ruleCheckMin: 60 },
  { ...tierPolicy(2), wakeDistance: 0.01, ruleCheckMin: 30 },
  { ...tierPolicy(3), wakeDistance: 0.005, ruleCheckMin: 15 },
];

export const DEFAULT_PRESET_ID: PresetId = 2;

export function isTier(value: unknown): value is Tier {
  return typeof value === "number" && (TIER_IDS as readonly number[]).includes(value);
}

export function tierPolicy(id: Tier): TierPolicy {
  const tier = TIERS.find((t) => t.id === id);
  if (!tier) throw new Error(`unknown tier ${id}`);
  return tier;
}

export function presetById(id: PresetId): Preset {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`unknown preset ${id}`);
  return preset;
}
