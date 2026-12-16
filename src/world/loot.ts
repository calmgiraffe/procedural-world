/**
 * Loot profiles: how much loot each kind of site spawns and its odds per
 * tier (see docs/PLAN.md, stage D). Stage D only records where loot can
 * go; items are rolled per match from the match seed in a later stage.
 *
 * "Best" means more, not exclusive: every site can roll the top tier, and
 * the large town only has better odds.
 *
 * Pure module (no three).
 */

export const LOOT_TIERS = ['common', 'uncommon', 'rare', 'epic'] as const;
export type LootTier = (typeof LOOT_TIERS)[number];

export type LootKind = 'town' | 'village' | 'hamlet' | 'lone' | 'landmark';

export interface LootProfile {
  /** Chance that a loot spot holds an item in a match. */
  spawnChance: number;
  /** Odds of each tier (LOOT_TIERS order), summing to 1. */
  odds: readonly [number, number, number, number];
}

export const LOOT: Record<LootKind, LootProfile> = {
  /** The large town: the most buildings, the most spots and the best odds. */
  town: { spawnChance: 0.7, odds: [0.38, 0.32, 0.2, 0.1] },
  /** Villages and hamlets: the main spread of drops. */
  village: { spawnChance: 0.6, odds: [0.46, 0.32, 0.16, 0.06] },
  hamlet: { spawnChance: 0.6, odds: [0.46, 0.32, 0.16, 0.06] },
  /** Farmhouses, barns and cabins: a little gear between towns, top tier low but not zero. */
  lone: { spawnChance: 0.5, odds: [0.56, 0.3, 0.11, 0.03] },
  /** Stage E (later): exposed or hard to reach, so the odds are high. */
  landmark: { spawnChance: 0.8, odds: [0.3, 0.3, 0.25, 0.15] },
};
