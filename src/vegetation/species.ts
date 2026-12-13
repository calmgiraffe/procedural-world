/**
 * Vegetation species and their level-of-detail ranges. Pure module: the
 * generation workers use it for placement, the renderer for models and LOD.
 *
 * Every species has a full-detail model near the camera and a simplified one
 * further out; trees also have a very cheap distant model. Each instance is
 * drawn by exactly one of them, chosen per instance in the vertex shader
 * from its distance to the camera.
 */

export const SPECIES = ['conifer', 'broadleaf', 'palm', 'cactus', 'bush', 'rock'] as const;
export type SpeciesName = (typeof SPECIES)[number];

export const SP_CONIFER = 0;
export const SP_BROADLEAF = 1;
export const SP_PALM = 2;
export const SP_CACTUS = 3;
export const SP_BUSH = 4;
export const SP_ROCK = 5;
export const SPECIES_COUNT = SPECIES.length;

/** Species that have a distant model; placement stores them first. */
export function hasDistantModel(species: number): boolean {
  return species === SP_CONIFER || species === SP_BROADLEAF;
}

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
  { detail: 120, simple: 520, distant: 1500 }, // conifer
  { detail: 120, simple: 520, distant: 1500 }, // broadleaf
  { detail: 130, simple: 900, distant: 0 }, // palm
  { detail: 110, simple: 700, distant: 0 }, // cactus
  { detail: 60, simple: 300, distant: 0 }, // bush
  { detail: 80, simple: 420, distant: 0 }, // rock
];

export const FADE_FRACTION = 0.15;

/** Largest distance at which any species is drawn. */
export const MAX_VEGETATION_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => Math.max(r.simple, r.distant)));
/** Largest full-detail distance. */
export const MAX_DETAIL_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => r.detail));
/** Largest simplified-model distance. */
export const MAX_SIMPLE_DISTANCE = Math.max(...SPECIES_RANGES.map((r) => r.simple));
/** Smallest distance at which any simplified model starts. */
export const MIN_DETAIL_DISTANCE = Math.min(...SPECIES_RANGES.map((r) => r.detail));

/** Tallest model at scale 1 plus margin, for bounding volumes (m). */
export const MAX_VEGETATION_HEIGHT = 28;

/**
 * Instance layout: VEG_STRIDE floats each.
 *  0..2 position (chunk-local x, absolute y, chunk-local z), 3 scale,
 *  4 yaw (radians), 5 species, 6 tint (0..1, species-specific meaning),
 *  7 shape (0..1, species-specific variation).
 */
export const VEG_STRIDE = 8;
