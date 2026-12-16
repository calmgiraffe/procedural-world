/**
 * Vegetation species, their odds per biome and their level-of-detail ranges.
 * Pure module: the generation workers use it for placement, the renderer for
 * models and LOD, the tests to check placement against the odds.
 *
 * Every species has a full-detail model near the camera and a simplified one
 * further out; trees also have a very cheap distant model. Each instance is
 * drawn by exactly one of them, chosen per instance in the vertex shader
 * from its distance to the camera.
 */
import { BIOME_COUNT, BIOME_MATERIALS, BIOMES, type BiomeName } from '../biomes/biomes.ts';

export const SPECIES = ['conifer', 'broadleaf', 'palm', 'cactus', 'bush', 'rock', 'jungle', 'deadTree', 'reeds'] as const;
export type SpeciesName = (typeof SPECIES)[number];

export const SP_CONIFER = 0;
export const SP_BROADLEAF = 1;
export const SP_PALM = 2;
export const SP_CACTUS = 3;
export const SP_BUSH = 4;
export const SP_ROCK = 5;
export const SP_JUNGLE = 6;
export const SP_DEAD = 7;
export const SP_REEDS = 8;
export const SPECIES_COUNT = SPECIES.length;

/** Species that have a distant model; placement stores them first. */
export function hasDistantModel(species: number): boolean {
  return species === SP_CONIFER || species === SP_BROADLEAF || species === SP_JUNGLE;
}

/**
 * Model variants per tree species (those with a distant model); other
 * species have one. A power of two: see treeVariant.
 */
export const TREE_VARIANTS = 4;

/** Number of model variants of a species. */
export function variantCount(species: number): number {
  return hasDistantModel(species) ? TREE_VARIANTS : 1;
}

/**
 * A tree's model variant, from its instance tint t in [0, 1]: floor(t × 4),
 * and the colour tint is the fractional part. Multiplying by a power of two
 * is exact in float32 and float64, so the renderer (CPU, detail draws) and
 * the vertex shader (simplified and distant models) always pick the same one.
 */
export function treeVariant(t: number): number {
  return Math.min(Math.floor(t * TREE_VARIANTS), TREE_VARIANTS - 1);
}

// ---------------------------------------------------------------------------
// Odds per biome
// ---------------------------------------------------------------------------

/** The candidate grid a species is placed on (see placement.ts). */
export const LAYER_TREES = 0;
export const LAYER_UNDERGROWTH = 1;
export const LAYER_ROCKS = 2;

export const SPECIES_LAYER: readonly number[] = [
  LAYER_TREES, // conifer
  LAYER_TREES, // broadleaf
  LAYER_TREES, // palm
  LAYER_TREES, // cactus
  LAYER_UNDERGROWTH, // bush
  LAYER_ROCKS, // rock
  LAYER_TREES, // jungle
  LAYER_TREES, // deadTree
  LAYER_UNDERGROWTH, // reeds
];

/**
 * How a biome's tree cover (BIOME_MATERIALS.canopyDensity, which is also
 * what the terrain shows past the trees' draw distance) splits between the
 * three tree species. Each row sums to 1 where the biome has trees.
 */
const TREE_MIX: Record<BiomeName, readonly [conifer: number, broadleaf: number, jungle: number]> = {
  grassland: [0.1, 0.9, 0],
  deciduous: [0.12, 0.88, 0],
  taiga: [1, 0, 0],
  tundra: [1, 0, 0],
  desert: [0, 0, 0],
  mesa: [1, 0, 0],
  marsh: [0, 1, 0],
  rainforest: [0, 0, 1],
  alpine: [1, 0, 0],
  coast: [0, 0, 0],
  ocean: [0, 0, 0],
};

type BiomeOdds = Partial<Record<BiomeName, number>>;

/** Odds of the species that don't come from the tree cover, per candidate of their layer. */
const OTHER_ODDS: Record<'palm' | 'cactus' | 'bush' | 'rock' | 'deadTree' | 'reeds', BiomeOdds> = {
  // Palms also need warmth (a site factor in placement.ts).
  palm: { coast: 0.14, rainforest: 0.04 },
  cactus: { desert: 0.045, mesa: 0.025 },
  deadTree: { desert: 0.008, mesa: 0.014, tundra: 0.016 },
  bush: {
    grassland: 0.1, deciduous: 0.14, taiga: 0.12, tundra: 0.16, desert: 0.06, mesa: 0.07,
    marsh: 0.06, rainforest: 0.32, alpine: 0.08, coast: 0.025,
  },
  // Reeds grow where marsh ground meets the water (site factor: height).
  reeds: { marsh: 0.6 },
  // Plus 0.35 x steepness everywhere (site factor).
  rock: {
    grassland: 0.02, deciduous: 0.02, taiga: 0.03, tundra: 0.12, desert: 0.1, mesa: 0.12,
    marsh: 0.005, rainforest: 0.02, alpine: 0.1, coast: 0.05, ocean: 0.02,
  },
};

/**
 * SPECIES_ODDS[s][b]: the odds that a candidate of species s's layer
 * becomes species s where biome b has full weight, before site factors
 * (slope, height, stream beds, clearings), which only ever lower them.
 * At a position, the odds are the biome weights times this table, so a
 * species never grows where every biome it lives in has zero weight.
 */
export const SPECIES_ODDS: readonly Float64Array[] = SPECIES.map((name, s) => {
  const row = new Float64Array(BIOME_COUNT);
  BIOMES.forEach((biome, b) => {
    if (s === SP_CONIFER || s === SP_BROADLEAF || s === SP_JUNGLE) {
      const mix = TREE_MIX[biome][s === SP_CONIFER ? 0 : s === SP_BROADLEAF ? 1 : 2];
      row[b] = BIOME_MATERIALS[biome].canopyDensity * mix;
    } else {
      row[b] = OTHER_ODDS[name as keyof typeof OTHER_ODDS][biome] ?? 0;
    }
  });
  return row;
});

/** Odds of species s for biome weights w (BIOME_COUNT): sum of w[b] x SPECIES_ODDS[s][b]. */
export function speciesOdds(s: number, w: Float64Array): number {
  const row = SPECIES_ODDS[s];
  let p = 0;
  for (let b = 0; b < BIOME_COUNT; b++) p += w[b] * row[b];
  return p;
}

// ---------------------------------------------------------------------------
// Level of detail
// ---------------------------------------------------------------------------

/**
 * Per species, in meters of distance from the camera to the instance:
 *  detail: full model below this distance,
 *  simple: simplified model up to this distance,
 *  distant: distant model up to this distance (0 = none: drawing ends at `simple`).
 * Instances shrink away over the last FADE_FRACTION of their last range.
 */
export interface SpeciesRanges {
  detail: number;
  simple: number;
  distant: number;
}

export const SPECIES_RANGES: readonly SpeciesRanges[] = [
  { detail: 150, simple: 800, distant: 1500 }, // conifer
  { detail: 150, simple: 800, distant: 1500 }, // broadleaf
  { detail: 130, simple: 900, distant: 0 }, // palm
  { detail: 110, simple: 700, distant: 0 }, // cactus
  { detail: 60, simple: 300, distant: 0 }, // bush
  { detail: 80, simple: 420, distant: 0 }, // rock
  { detail: 150, simple: 800, distant: 1500 }, // jungle
  { detail: 110, simple: 650, distant: 0 }, // deadTree
  { detail: 45, simple: 200, distant: 0 }, // reeds
];

export const FADE_FRACTION = 0.15;

/**
 * Simplified models cast shadows only up to this distance from the camera (m);
 * they shrink out of the shadow pass over its last FADE_FRACTION. Further out a
 * plant's shadow covers a few shadow-map texels at most.
 */
export const SIMPLE_SHADOW_END = 400;

/** Largest distance at which any species is drawn. */
export const MAX_VEGETATION_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => Math.max(r.simple, r.distant)));
/** Largest full-detail distance. */
export const MAX_DETAIL_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => r.detail));
/** Largest simplified-model distance. */
export const MAX_SIMPLE_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => r.simple));
/** Smallest distance at which any simplified model starts. */
export const MIN_DETAIL_DISTANCE = Math.min(...SPECIES_RANGES.map((r) => r.detail));

/** Tallest model at scale 1 plus margin, for bounding volumes (m). */
export const MAX_VEGETATION_HEIGHT = 30;

/**
 * Instance layout: VEG_STRIDE floats each.
 *  0..2 position (chunk-local x, absolute y, chunk-local z), 3 scale,
 *  4 yaw (radians), 5 species, 6 tint (0..1, species-specific meaning;
 *  for trees it also selects the model variant, see treeVariant),
 *  7 shape (0..1, species-specific variation).
 */
export const VEG_STRIDE = 8;
